(function (global) {
  'use strict';

  var EARLIEST_START_MIN = 9 * 60;      // 最早上班时间 09:00，早于该时间按 09:00 计
  var WEEKDAY_WORK_MIN = 8 * 60;        // 工作日标准有效工时 8h
  var OVERTIME_START_MIN = 90;          // 加班满 1.5h 才开始计入
  var WEEKEND_OVERTIME_START_MIN = 30;  // 周末加班满 0.5h 起算
  var OVERTIME_STEP_MIN = 30;           // 之后每满 0.5h 累加
  var EFFECTIVE_STEP_MIN = 30;          // 有效工时按 0.5h 向下取整
  var WEEKDAY_BONUS_MIN = Math.round(10.5 * 60); // 工作日补助门槛 10.5h
  var WEEKEND_BONUS_MIN = 8 * 60;       // 周末补助门槛 8h
  var BONUS_AMOUNT = 60;                // 每日补助金额
  var MONTH_TARGET_MIN = 240 * 60;      // 每月建议总工时下限 240h
  var DAILY_TARGET_MIN = 11.5 * 60;     // 每日目标工时 11.5h

  // 2027 年法定节假日（依据国务院办公厅 2026-11-05 通知）
  var HOLIDAYS_2027 = [
    '2027-01-01', '2027-01-02', '2027-01-03',
    '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09',
    '2027-02-10', '2027-02-11', '2027-02-12', '2027-02-13',
    '2027-04-03', '2027-04-04', '2027-04-05',
    '2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05',
    '2027-06-09',
    '2027-09-15',
    '2027-10-01', '2027-10-02', '2027-10-03', '2027-10-04',
    '2027-10-05', '2027-10-06', '2027-10-07'
  ];
  // 2027 年调休上班日（周末补班）
  var MAKEUP_WORKDAYS_2027 = [
    '2027-01-31', '2027-02-14', '2027-05-08', '2027-09-26', '2027-10-09'
  ];
  var HOLIDAY_SET = {};
  var MAKEUP_SET = {};
  HOLIDAYS_2027.forEach(function (k) { HOLIDAY_SET[k] = true; });
  MAKEUP_WORKDAYS_2027.forEach(function (k) { MAKEUP_SET[k] = true; });

  function pad2(n) {
    return (n < 10 ? '0' : '') + n;
  }

  function dateKey(date) {
    return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
  }

  function parseDateKey(key) {
    var parts = key.split('-').map(Number);
    return new Date(parts[0], parts[1] - 1, parts[2]);
  }

  function isWeekend(key) {
    var day = parseDateKey(key).getDay();
    return day === 0 || day === 6;
  }

  function timeToMinutes(value) {
    if (!value) return null;
    var m = /^(\d{1,2}):(\d{2})$/.exec(value);
    if (!m) return null;
    var h = Number(m[1]);
    var min = Number(m[2]);
    if (h > 23 || min > 59) return null;
    return h * 60 + min;
  }

  function minutesToTime(min) {
    var v = ((Math.round(min) % 1440) + 1440) % 1440;
    return pad2(Math.floor(v / 60)) + ':' + pad2(v % 60);
  }

  function overlapMs(aStart, aEnd, bStart, bEnd) {
    return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
  }

  // 逐个自然日累计与指定休息时段的重叠毫秒数
  function breakMsBetween(startMs, endMs, breakStartMin, breakEndMin) {
    var total = 0;
    var cursor = new Date(startMs);
    cursor.setHours(0, 0, 0, 0);
    var guard = 0;
    while (cursor.getTime() < endMs && guard < 400) {
      var y = cursor.getFullYear();
      var mo = cursor.getMonth();
      var d = cursor.getDate();
      total += overlapMs(
        startMs, endMs,
        new Date(y, mo, d, 0, breakStartMin).getTime(),
        new Date(y, mo, d, 0, breakEndMin).getTime()
      );
      cursor.setDate(cursor.getDate() + 1);
      guard++;
    }
    return total;
  }

  function overlapMin(aStart, aEnd, bStart, bEnd) {
    return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
  }

  // 请假时长（分钟）：09:00 前按 09:00 起算，按 0.5h 向下取整，
  // 与有效工时口径保持一致：
  // 18:30（含）前结束只扣午休并按 8h 封顶（如 09:30–18:30 计 8h）；
  // 18:30 之后结束再扣除晚餐休息。
  function leaveMinutesOf(startMin, endMin) {
    if (!Number.isFinite(startMin) || !Number.isFinite(endMin) || endMin <= startMin) return 0;
    var start = Math.max(startMin, EARLIEST_START_MIN);
    if (endMin <= start) return 0;
    var raw = endMin - start;
    var lunchMin = overlapMin(start, endMin, 12 * 60, 13 * 60);
    var result;
    if (endMin <= 18 * 60 + 30) {
      result = Math.min(raw - lunchMin, WEEKDAY_WORK_MIN);
    } else {
      var dinnerMin = overlapMin(start, endMin, 18 * 60, 18 * 60 + 30);
      result = raw - lunchMin - dinnerMin;
    }
    result = Math.max(0, result);
    return Math.floor(result / EFFECTIVE_STEP_MIN) * EFFECTIVE_STEP_MIN;
  }

  // 有效工时（分钟）
  // 09:00 前上班按 09:00 计；下班早于 08:00 视为次日。
  // 18:30 及之前下班：扣除午休后按 8h 封顶（对应给定示例）；
  // 18:30 之后下班：按实际时长扣除午休与晚餐休息。
  // 传入 excludeStartMin / excludeEndMin 时，该时段（请假）从有效工时中扣除。
  // 最终按 0.5h 向下取整，不满 0.5h 的部分不计。
  function effectiveMinutesOf(key, startMin, endMin, excludeStartMin, excludeEndMin) {
    var day = parseDateKey(key);
    var y = day.getFullYear();
    var mo = day.getMonth();
    var d = day.getDate();
    var crossDay = endMin < 8 * 60;
    var start = new Date(y, mo, d, 0, startMin);
    var end = crossDay ? new Date(y, mo, d + 1, 0, endMin) : new Date(y, mo, d, 0, endMin);
    var earliest = new Date(y, mo, d, 9, 0);
    if (start < earliest) start = earliest;
    if (end <= start) return 0;

    var startMs = start.getTime();
    var endMs = end.getTime();
    var grossMin = (endMs - startMs) / 60000;
    var lunchMin = breakMsBetween(startMs, endMs, 12 * 60, 13 * 60) / 60000;

    // 请假与上班时段重叠的部分已包含在上下班时长里，需要扣除；
    // 落在午休/晚餐休息内的请假本来就不计时，无需重复扣除。
    var excludedMin = 0;
    if (Number.isFinite(excludeStartMin) && Number.isFinite(excludeEndMin) && excludeEndMin > excludeStartMin) {
      var exStartMs = new Date(y, mo, d, 0, excludeStartMin).getTime();
      var exEndMs = new Date(y, mo, d, 0, excludeEndMin).getTime();
      var overlap = overlapMs(startMs, endMs, exStartMs, exEndMs) / 60000;
      var overlapStart = Math.max(startMs, exStartMs);
      var overlapEnd = Math.min(endMs, exEndMs);
      var exLunchMin = overlapMs(overlapStart, overlapEnd,
        new Date(y, mo, d, 12, 0).getTime(), new Date(y, mo, d, 13, 0).getTime()) / 60000;
      var exDinnerMin = overlapMs(overlapStart, overlapEnd,
        new Date(y, mo, d, 18, 0).getTime(), new Date(y, mo, d, 18, 30).getTime()) / 60000;
      excludedMin = Math.max(0, overlap - exLunchMin - exDinnerMin);
    }

    var result;
    if (!crossDay && endMin <= 18 * 60 + 30) {
      result = Math.min(grossMin - lunchMin - excludedMin, WEEKDAY_WORK_MIN);
    } else {
      var dinnerMin = breakMsBetween(startMs, endMs, 18 * 60, 18 * 60 + 30) / 60000;
      result = grossMin - lunchMin - dinnerMin - excludedMin;
    }
    result = Math.max(0, Math.round(result));
    return Math.floor(result / EFFECTIVE_STEP_MIN) * EFFECTIVE_STEP_MIN;
  }

  // 加班时长（分钟）：工作日超出 8h 的部分满 1.5h 起算；
  // 周末从 0.5h 起算；之后每满 0.5h 累加
  function overtimeMinutesOf(effectiveMin, key) {
    var weekend = isWeekend(key);
    var start = weekend ? WEEKEND_OVERTIME_START_MIN : OVERTIME_START_MIN;
    var raw = weekend ? effectiveMin : effectiveMin - WEEKDAY_WORK_MIN;
    if (raw < start) return 0;
    return start + Math.floor((raw - start) / OVERTIME_STEP_MIN) * OVERTIME_STEP_MIN;
  }

  function bonusOf(effectiveMin, key) {
    var threshold = isWeekend(key) ? WEEKEND_BONUS_MIN : WEEKDAY_BONUS_MIN;
    return effectiveMin >= threshold ? BONUS_AMOUNT : 0;
  }

  function calcDay(key, startMin, endMin, leaveStartMin, leaveEndMin) {
    var hasLeave = Number.isFinite(leaveStartMin) && Number.isFinite(leaveEndMin) && leaveEndMin > leaveStartMin;
    var leaveMin = hasLeave ? leaveMinutesOf(leaveStartMin, leaveEndMin) : 0;

    // 没有上班打卡但有下班打卡时，请假最早时间视为上班打卡时间
    var workStart = startMin;
    if (!Number.isFinite(workStart) && hasLeave && Number.isFinite(endMin)) {
      workStart = leaveStartMin;
    }
    var hasWork = Number.isFinite(workStart) && Number.isFinite(endMin);

    // 实际出勤的有效工时（扣除与请假重叠的部分，请假不计加班）
    var workEffectiveMin = hasWork
      ? effectiveMinutesOf(key, workStart, endMin, leaveStartMin, leaveEndMin)
      : 0;
    // 请假时长同样计入有效工时，但不产生加班
    var effectiveMin = workEffectiveMin + leaveMin;

    // 整天请假（覆盖标准工作日 09:30–18:30）不计算加班
    var fullDayLeave = hasLeave && leaveStartMin <= 9 * 60 + 30 && leaveMin >= WEEKDAY_WORK_MIN;

    var displayStart = null;
    var displayEnd = null;
    if (hasWork) {
      displayStart = workStart;
      displayEnd = endMin;
    }
    if (hasLeave) {
      displayStart = displayStart == null ? leaveStartMin : Math.min(displayStart, leaveStartMin);
      displayEnd = displayEnd == null ? leaveEndMin : Math.max(displayEnd, leaveEndMin);
    }

    return {
      weekend: isWeekend(key),
      complete: hasWork || hasLeave,
      hasWork: hasWork,
      hasLeave: hasLeave,
      startMin: displayStart,
      endMin: displayEnd,
      workEffectiveMin: workEffectiveMin,
      leaveMin: leaveMin,
      effectiveMin: effectiveMin,
      fullDayLeave: fullDayLeave,
      // 加班按请假后的完整有效工时计算（如 09:00-22:30 计 12h，加班 4h）；
      // 云效工时 = 有效工时 − 请假时长，在汇总时再扣除。
      overtimeMin: (hasWork && !fullDayLeave) ? overtimeMinutesOf(effectiveMin, key) : 0,
      bonus: (hasWork || hasLeave) ? bonusOf(effectiveMin, key) : 0
    };
  }

  // 当月应出勤天数：周一至周五，扣除法定节假日，加上调休上班日
  function workdaysInMonth(monthKey) {
    var parts = monthKey.split('-').map(Number);
    var year = parts[0];
    var month = parts[1];
    var daysInMonth = new Date(year, month, 0).getDate();
    var count = 0;
    for (var d = 1; d <= daysInMonth; d++) {
      var date = new Date(year, month - 1, d);
      var key = dateKey(date);
      var w = date.getDay();
      var isWorkday = MAKEUP_SET[key] || (w !== 0 && w !== 6 && !HOLIDAY_SET[key]);
      if (isWorkday) count++;
    }
    return count;
  }

  // 指定日期区间内的应出勤天数：周一至周五，扣除法定节假日（不含周末与调休上班日）
  function workdaysBetween(startKey, endKey) {
    if (!startKey || !endKey || startKey > endKey) return 0;
    var cursor = parseDateKey(startKey);
    var end = parseDateKey(endKey);
    var count = 0;
    var guard = 0;
    while (cursor <= end && guard < 4000) {
      var w = cursor.getDay();
      if (w !== 0 && w !== 6 && !HOLIDAY_SET[dateKey(cursor)]) count++;
      cursor.setDate(cursor.getDate() + 1);
      guard++;
    }
    return count;
  }

  // 当月目标工时（分钟）= 应出勤天数 × 11.5h，低于 240h 时按 240h
  function monthTargetMinutesOf(monthKey) {
    return Math.max(MONTH_TARGET_MIN, workdaysInMonth(monthKey) * DAILY_TARGET_MIN);
  }

  // 建议日均工时（分钟）= 当月目标工时 / 当月应出勤天数
  function suggestedDailyMinutesOf(monthKey) {
    var days = workdaysInMonth(monthKey);
    return days ? monthTargetMinutesOf(monthKey) / days : 0;
  }

  var api = {
    EARLIEST_START_MIN: EARLIEST_START_MIN,
    WEEKDAY_WORK_MIN: WEEKDAY_WORK_MIN,
    OVERTIME_START_MIN: OVERTIME_START_MIN,
    WEEKEND_OVERTIME_START_MIN: WEEKEND_OVERTIME_START_MIN,
    OVERTIME_STEP_MIN: OVERTIME_STEP_MIN,
    EFFECTIVE_STEP_MIN: EFFECTIVE_STEP_MIN,
    WEEKDAY_BONUS_MIN: WEEKDAY_BONUS_MIN,
    WEEKEND_BONUS_MIN: WEEKEND_BONUS_MIN,
    BONUS_AMOUNT: BONUS_AMOUNT,
    MONTH_TARGET_MIN: MONTH_TARGET_MIN,
    pad2: pad2,
    dateKey: dateKey,
    parseDateKey: parseDateKey,
    isWeekend: isWeekend,
    timeToMinutes: timeToMinutes,
    minutesToTime: minutesToTime,
    leaveMinutesOf: leaveMinutesOf,
    effectiveMinutesOf: effectiveMinutesOf,
    overtimeMinutesOf: overtimeMinutesOf,
    bonusOf: bonusOf,
    calcDay: calcDay,
    workdaysInMonth: workdaysInMonth,
    workdaysBetween: workdaysBetween,
    suggestedDailyMinutesOf: suggestedDailyMinutesOf,
    monthTargetMinutesOf: monthTargetMinutesOf
  };

  global.WorkCalc = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
