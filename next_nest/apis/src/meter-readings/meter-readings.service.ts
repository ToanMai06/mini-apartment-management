import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { BillingCalculatorService } from 'src/billing/billing-calculator.service';
import { BillableContract, METER_LABELS } from 'src/billing/billing.types';
import { meterSegments, totalConsumption } from 'src/billing/meter-segments';
import { DetailCode } from 'src/common/constants/error-codes';
import { selectOne, selectRows } from 'src/common/database/query.util';
import { AppException, ErrorDetail } from 'src/common/exceptions/app.exception';
import { addPeriods, periodOf, previousPeriod, toVnDateTime } from 'src/common/utils/date.util';
import { MeterType } from 'src/contracts/enums/contract.enum';
import { FindMeterReadingsDto, SaveMeterReadingsDto } from './dto/meter-reading.dto';

type ReadingRow = {
  room_id: string;
  meter_type: MeterType;
  period: string;
  previous_reading: number;
  current_reading: number;
  is_locked: boolean;
  recorded_by: string;
  recorded_by_name: string;
  recorded_at: Date;
  replacement_id: string | null;
};

type ReplacementRow = {
  id: string;
  room_id: string;
  meter_type: MeterType;
  status: 'PENDING' | 'APPROVED';
  replaced_on: string;
  old_final_reading: number;
  new_start_reading: number;
};

/** Phiếu thay công tơ chờ duyệt hoặc đã duyệt của dòng. */
type RowReplacement = {
  id: string;
  status: 'PENDING' | 'APPROVED';
  replacedOn: string;
  oldFinalReading: number;
  newStartReading: number;
};

type Row = {
  roomId: string;
  roomCode: string;
  meterType: MeterType;
  period: string;
  previousReading: number | null;
  currentReading: number | null;
  consumption: number | null;
  isLocked: boolean;
  replacement: RowReplacement | null;
  recordedBy: { id: string; fullName: string } | null;
  recordedAt: string | null;
};

@Injectable()
export class MeterReadingsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly calculator: BillingCalculatorService,
  ) {}

  // Mỗi phòng được lập hóa đơn × mỗi loại công tơ đang dùng
  async findAll(query: FindMeterReadingsDto) {
    const rows = await this.buildRows(this.dataSource.manager, query.period);
    return rows.filter(
      (r) => (!query.meterType || r.meterType === query.meterType) && (!query.missingOnly || r.currentReading === null),
    );
  }

  // Lưu tất cả hoặc không lưu dòng nào
  async save(dto: SaveMeterReadingsDto, userId: string) {
    return this.dataSource.transaction(async (manager) => {
      // Khóa chia sẻ kỳ đến hết giao dịch: Kế toán xóa kỳ cùng lúc thì một bên phải chờ bên kia,
      // không còn cảnh xóa kỳ xong mà chỉ số vẫn được ghi vào tháng đó
      const period = await selectOne<{ id: string }>(
        manager,
        `select id from public.billing_periods where period = $1 for share`,
        [dto.period],
      );
      if (!period) throw new AppException('PERIOD_NOT_FOUND');

      // Cùng khóa phòng với phát hành hóa đơn. Hai kỳ liền nhau phải đọc mốc sau khi bên kia lưu xong.
      const roomIds = [...new Set(dto.items.map((item) => item.roomId))];
      await manager.query('select id from public.rooms where id = any($1::uuid[]) order by id for update', [roomIds]);
      const rows = await this.buildRows(manager, dto.period);
      const activeTypes = new Set(rows.map((r) => r.meterType));
      const billableRooms = new Set(rows.map((r) => r.roomId));
      const details: ErrorDetail[] = [];

      for (const [i, item] of dto.items.entries()) {
        if (!billableRooms.has(item.roomId)) throw new AppException('ROOM_NOT_OCCUPIED');
        if (!activeTypes.has(item.meterType)) {
          details.push({
            field: `items[${i}].meterType`,
            code: DetailCode.INVALID_FORMAT,
            message: `Chưa có khoản thu ${METER_LABELS[item.meterType]} đang dùng`,
          });
          continue;
        }
        const row = rows.find((r) => r.roomId === item.roomId && r.meterType === item.meterType) as Row;
        if (row.isLocked) throw new AppException('METER_READING_LOCKED');
        const field = `items[${i}].currentReading`;
        const replacement = row.replacement;
        if (replacement?.status === 'PENDING') {
          details.push({
            field,
            code: DetailCode.METER_REPLACEMENT_PENDING,
            message: `Phiếu thay công tơ ${METER_LABELS[item.meterType]} phòng ${row.roomCode} chờ Chủ nhà duyệt`,
          });
        } else if (row.previousReading === null) {
          details.push({
            field,
            code: DetailCode.PREVIOUS_READING_MISSING,
            message: `Phòng ${row.roomCode} chưa ghi chỉ số ${METER_LABELS[item.meterType]} kỳ trước`,
          });
        } else if (replacement && replacement.oldFinalReading < row.previousReading) {
          details.push({
            field,
            code: DetailCode.READING_DECREASED,
            message: `Chỉ số cuối công tơ cũ (${replacement.oldFinalReading}) nhỏ hơn chỉ số cũ (${row.previousReading})`,
          });
        } else if (replacement && item.currentReading < replacement.newStartReading) {
          details.push({
            field,
            code: DetailCode.READING_DECREASED,
            message: `Chỉ số mới nhỏ hơn chỉ số đầu công tơ mới (${replacement.newStartReading})`,
          });
        } else if (!replacement && item.currentReading < row.previousReading) {
          details.push({
            field,
            code: DetailCode.READING_DECREASED,
            message: `Chỉ số mới nhỏ hơn chỉ số cũ (${row.previousReading})`,
          });
        }
      }
      if (details.length > 0) throw new AppException('VALIDATION_ERROR', details);

      await this.syncNextPeriod(manager, dto, roomIds);
      for (const item of dto.items) {
        const row = rows.find((r) => r.roomId === item.roomId && r.meterType === item.meterType) as Row;
        // Kỳ có thay công tơ: lưu bản chép phiếu đã duyệt (trigger kiểm tra khớp phiếu)
        const replacement = row.replacement;
        // Ghi lại dòng đã có là cập nhật; dòng đã khóa bị trigger chặn (METER_READING_LOCKED)
        await manager.query(
          `insert into public.meter_readings
             (room_id, meter_type, period, previous_reading, current_reading, recorded_by,
              replacement_id, replaced_old_final, replaced_new_start)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           on conflict (room_id, meter_type, period) do update set
             previous_reading = excluded.previous_reading, current_reading = excluded.current_reading,
             recorded_by = excluded.recorded_by, recorded_at = now(), replacement_id = excluded.replacement_id,
             replaced_old_final = excluded.replaced_old_final, replaced_new_start = excluded.replaced_new_start`,
          [
            item.roomId,
            item.meterType,
            dto.period,
            row.previousReading,
            item.currentReading,
            userId,
            replacement?.id ?? null,
            replacement?.oldFinalReading ?? null,
            replacement?.newStartReading ?? null,
          ],
        );
      }

      const saved = await this.buildRows(manager, dto.period);
      return saved.filter((r) => dto.items.some((i) => i.roomId === r.roomId && i.meterType === r.meterType));
    });
  }

  // Chỉ kỳ kế tiếp phụ thuộc vào chỉ số vừa sửa. Hợp đồng mới thì dùng số bàn giao.
  private async syncNextPeriod(manager: EntityManager, dto: SaveMeterReadingsDto, roomIds: string[]) {
    const next = addPeriods(dto.period, 1);
    const readings = await selectRows<ReadingRow & { replaced_old_final: number | null }>(
      manager,
      `select room_id, meter_type, previous_reading, current_reading, is_locked, replaced_old_final
         from public.meter_readings where period = $1 and room_id = any($2::uuid[]) for update`,
      [next, roomIds],
    );
    if (!readings.length) return;
    const contracts = await this.calculator.billableContracts(manager, next);
    const continuing = new Set(contracts.filter((c) => periodOf(c.start_date) < next).map((c) => c.room_id));
    for (const [i, item] of dto.items.entries()) {
      if (!continuing.has(item.roomId)) continue;
      const row = readings.find((r) => r.room_id === item.roomId && r.meter_type === item.meterType);
      if (!row || row.previous_reading === item.currentReading) continue;
      if (row.is_locked) throw new AppException('METER_READING_LOCKED');
      const limit = row.replaced_old_final ?? row.current_reading;
      if (item.currentReading > limit) {
        throw AppException.field(
          `items[${i}].currentReading`,
          DetailCode.READING_DECREASED,
          `Chỉ số mới vượt chỉ số cuối công tơ kỳ ${next} (${limit})`,
        );
      }
      await manager.query(
        `update public.meter_readings set previous_reading = $1
          where room_id = $2 and meter_type = $3 and period = $4`,
        [item.currentReading, item.roomId, item.meterType, next],
      );
    }
  }

  /**
   * Chỉ số cũ: kỳ đầu của hợp đồng lấy chỉ số bàn giao; các kỳ sau lấy chỉ số mới
   * của kỳ trước của phòng, `null` nếu kỳ trước chưa ghi.
   */
  private async buildRows(manager: EntityManager, period: string): Promise<Row[]> {
    const contracts = await this.calculator.billableContracts(manager, period);
    if (contracts.length === 0) return [];

    const types = await selectRows<{ meter_type: MeterType }>(
      manager,
      `select distinct meter_type from public.charge_types
        where calculation_method = 'METER' and is_active order by meter_type`,
    );
    const roomIds = contracts.map((c) => c.room_id);
    // Chạy lần lượt: ghi chỉ số nhiều phòng gọi hàm này trong giao dịch, manager chỉ có một kết nối, gửi chồng truy vấn thì pg 9 báo lỗi
    const current = await selectRows<ReadingRow>(
      manager,
      `select m.*, u.full_name as recorded_by_name from public.meter_readings m
         join public.users u on u.id = m.recorded_by
        where m.period = $1 and m.room_id = any($2::uuid[])`,
      [period, roomIds],
    );
    const previous = await selectRows<ReadingRow>(
      manager,
      `select room_id, meter_type, current_reading from public.meter_readings
        where period = $1 and room_id = any($2::uuid[])`,
      [previousPeriod(period), roomIds],
    );
    const issued = await selectRows<{ room_id: string }>(
      manager,
      `select i.room_id from public.invoices i join public.billing_periods bp on bp.id = i.period_id
        where bp.period = $1 and i.invoice_type = 'MONTHLY'`,
      [period],
    );
    const replacements = await selectRows<ReplacementRow>(
      manager,
      `select id, room_id, meter_type, status, replaced_on, old_final_reading, new_start_reading
         from public.meter_replacements
        where period = $1 and room_id = any($2::uuid[]) and status in ('PENDING', 'APPROVED')`,
      [period, roomIds],
    );
    const issuedRooms = new Set(issued.map((r) => r.room_id));

    return contracts.flatMap((contract) =>
      types.map(({ meter_type: type }) => {
        const saved = current.find((r) => r.room_id === contract.room_id && r.meter_type === type);
        const computed =
          periodOf(contract.start_date) === period
            ? initialReading(contract, type)
            : (previous.find((r) => r.room_id === contract.room_id && r.meter_type === type)?.current_reading ?? null);
        // Dòng đã khóa giữ chỉ số cũ đã lập hóa đơn
        const previousReading = saved?.is_locked ? saved.previous_reading : computed;
        // Phiếu thay trước ngày bắt đầu hợp đồng (thay giữa hai lượt thuê) không áp cho hợp đồng này
        const found = replacements.find(
          (r) => r.room_id === contract.room_id && r.meter_type === type && r.replaced_on >= contract.start_date,
        );
        const replacement: RowReplacement | null = found
          ? {
              id: found.id,
              status: found.status,
              replacedOn: found.replaced_on,
              oldFinalReading: found.old_final_reading,
              newStartReading: found.new_start_reading,
            }
          : null;
        // Tiêu thụ theo từng công tơ khi dòng đã ghi kèm phiếu thay công tơ
        const changes = saved?.replacement_id && replacement ? [replacement] : [];
        return {
          roomId: contract.room_id,
          roomCode: contract.room_code,
          meterType: type,
          period,
          previousReading,
          currentReading: saved?.current_reading ?? null,
          consumption:
            saved && previousReading !== null
              ? totalConsumption(meterSegments(previousReading, saved.current_reading, changes))
              : null,
          isLocked: (saved?.is_locked ?? false) || issuedRooms.has(contract.room_id),
          replacement,
          recordedBy: saved ? { id: saved.recorded_by, fullName: saved.recorded_by_name } : null,
          recordedAt: toVnDateTime(saved?.recorded_at),
        };
      }),
    );
  }
}

export function initialReading(contract: BillableContract, type: MeterType) {
  return type === MeterType.ELECTRICITY ? contract.initial_electricity_reading : contract.initial_water_reading;
}
