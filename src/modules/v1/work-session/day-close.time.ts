/** "HH:mm" → [hour, minute]; falls back to 23:45. */
export const parseCloseTime = (value?: string): [number, number] => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value?.trim() ?? '');
  const hour = match ? Number(match[1]) : NaN;
  const minute = match ? Number(match[2]) : NaN;
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59
    ? [hour, minute]
    : [23, 45];
};

/** Next occurrence of hour:minute (business time zone) after `from`. */
export const nextRunAt = (
  [hour, minute]: [number, number],
  from: Date = new Date(),
) => {
  const next = new Date(from);
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= from.getTime()) next.setDate(next.getDate() + 1);
  return next;
};
