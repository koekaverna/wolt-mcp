/**
 * Scheduled delivery slots. [OBSERVED LIVE] The anonymous dynamic venue response has
 * venue.delivery_configs[] with schedule "time_slot" and
 * tso_schedule:[{day:"Tomorrow", day_short, time_slots:[{time_slot_start, time_slot_end, time_slot_formatted, discount}]}];
 * the checkout response repeats them. The chosen slot goes into the checkout plan as
 * delivery_config.schedule "time_slot" + time_slot {start,end} and top-level time_slot_order {start,end}
 * (ISO strings as given) - observed live to change the price; and into the purchase as
 * time_slot_order {time_slot_start:{$date:ms}, time_slot_end:{$date:ms}, type:"REGULAR_TSO"} [BUNDLE].
 */
import { arr, get, str } from "./format.js";
import type { DeliverySlot } from "./service.js";

export function offeredSlots(deliveryConfigs: unknown[], method: string): DeliverySlot[] {
  const out: DeliverySlot[] = [];
  const seen = new Set<string>();
  for (const c of deliveryConfigs) {
    if (str(get(c, "schedule")) !== "time_slot") continue;
    const m = str(get(c, "method"));
    if (m && m !== method) continue;
    for (const d of arr(get(c, "tso_schedule"))) {
      const day = str(get(d, "day")) ?? "";
      for (const s of arr(get(d, "time_slots"))) {
        const start = str(get(s, "time_slot_start"));
        const end = str(get(s, "time_slot_end"));
        if (!start || !end || seen.has(start)) continue;
        seen.add(start);
        out.push({ day, start, end, formatted: str(get(s, "time_slot_formatted")) ?? `${start.slice(11, 16)}–${end.slice(11, 16)}` });
      }
    }
  }
  return out;
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Match a requested slot: "first" / "earliest"; the exact time_slot_start; "YYYY-MM-DD HH:MM" or "YYYY-MM-DDTHH:MM"
 * (venue-local start); "<day label> HH:MM" such as "Tomorrow 09:30" or "Wed 18/11 10:30".
 */
export function pickSlot(slots: DeliverySlot[], request: string): { slot?: DeliverySlot; error?: string } {
  if (slots.length === 0) return { error: "this venue currently offers no schedulable delivery slots for this delivery method" };
  const r = norm(request);
  const list = () => slots.slice(0, 12).map((s) => `${s.day} ${s.formatted} (${s.start})`).join("; ");
  if (r === "first" || r === "earliest" || r === "next") return { slot: slots[0] };
  const exact = slots.find((s) => s.start === request.trim());
  if (exact) return { slot: exact };
  const dt = r.match(/^(\d{4}-\d{2}-\d{2})[ t](\d{1,2}):(\d{2})/);
  if (dt) {
    const key = `${dt[1]}T${dt[2]!.padStart(2, "0")}:${dt[3]}`;
    const s = slots.find((x) => x.start.startsWith(key));
    return s ? { slot: s } : { error: `no slot starts at ${key}. Offered: ${list()}` };
  }
  const dayTime = r.match(/^(.*\S)\s+(\d{1,2}):(\d{2})$/);
  if (dayTime) {
    const day = dayTime[1]!;
    const hhmm = `${dayTime[2]!.padStart(2, "0")}:${dayTime[3]}`;
    const s = slots.find((x) => norm(x.day) === day && x.start.slice(11, 16) === hhmm);
    return s ? { slot: s } : { error: `no slot "${request}". Offered: ${list()}` };
  }
  return { error: `could not understand delivery_slot "${request}". Use "first", a time_slot_start, "YYYY-MM-DD HH:MM" or "<day> HH:MM". Offered: ${list()}` };
}

/** Purchase-body form [BUNDLE purchase builder]. */
export function purchaseTimeSlot(slot: DeliverySlot): Record<string, unknown> {
  return {
    time_slot_start: { $date: Date.parse(slot.start) },
    time_slot_end: { $date: Date.parse(slot.end) },
    type: "REGULAR_TSO",
  };
}
