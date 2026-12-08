// The receptionist's tools. They run inside the relay. The clinic, its hours and its diary below are sample data:
// replace them with calls to your own booking system (fetch it here, with `context.signal`).
//
// In a project made with create-max-agent this file sits beside the relay's `server/` folder; in the kit's
// `templates/receptionist/` it sits two folders below it, which is why the import differs there.
import { defineTool, defineTools } from "../../server/tools/index";

const INFO: Record<string, string> = {
  hours: "Monday to Friday 8:00 to 18:00, Saturday 9:00 to 13:00, closed on Sunday.",
  address: "12 Harbour Street, second floor, above the pharmacy.",
  parking: "Free parking behind the building for two hours; the entrance is on Mill Lane.",
  insurance: "Most major dental plans are accepted. Bring your insurance card to the first visit.",
  services: "Check-ups, cleanings, fillings, whitening and consultations for braces.",
  emergency: "For pain or an emergency, call the emergency line on 555 0199, day or night."
};

const SERVICES: Record<string, { minutes: number; times: string[] }> = {
  checkup: { minutes: 30, times: ["09:00", "11:30", "15:00", "16:30"] },
  cleaning: { minutes: 45, times: ["08:30", "11:30", "14:00"] },
  consultation: { minutes: 20, times: ["10:00", "13:30", "17:00"] }
};

const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** Booked times, by "day service time". Kept in memory: it starts empty whenever the relay starts. */
const booked = new Map<string, { name: string; phone: string; code: string }>();
let nextCode = 1001;

function serviceFrom(value: unknown): string | undefined {
  const text = String(value ?? "").toLowerCase();
  if (text.includes("clean")) return "cleaning";
  if (text.includes("consult") || text.includes("brace")) return "consultation";
  if (text.includes("check") || text.includes("exam")) return "checkup";
  return undefined;
}

function dayFrom(value: unknown): string | undefined {
  const text = String(value ?? "").toLowerCase();
  return DAYS.find((day) => text.includes(day));
}

function freeTimes(day: string, service: string): string[] {
  const times = SERVICES[service]!.times.filter((time) => !booked.has(`${day} ${service} ${time}`));
  // Saturday is a morning clinic.
  return day === "saturday" ? times.filter((time) => time < "13:00") : times;
}

export default defineTools([
  defineTool<{ topic: string }>({
    name: "business_info",
    description: "Facts about the clinic. Topic is one of: hours, address, parking, insurance, services, emergency.",
    parameters: {
      type: "object",
      properties: {
        topic: { type: "string", enum: Object.keys(INFO), description: "What the caller asked about." }
      },
      required: ["topic"]
    },
    handler({ topic }) {
      const answer = INFO[String(topic).toLowerCase()];
      return answer ? { topic, answer } : { found: false, topics: Object.keys(INFO) };
    }
  }),
  defineTool<{ service: string; day: string }>({
    name: "find_appointment_slots",
    description:
      "Free appointment times for a service on a weekday. Services: checkup, cleaning, consultation. Days: Monday to Saturday.",
    parameters: {
      type: "object",
      properties: {
        service: { type: "string", description: "checkup, cleaning or consultation." },
        day: { type: "string", description: "A weekday, such as Tuesday." }
      },
      required: ["service", "day"]
    },
    handler({ service, day }) {
      const which = serviceFrom(service);
      const when = dayFrom(day);
      if (!which) return { error: "Unknown service. Offer a checkup, a cleaning or a consultation." };
      if (!when) return { error: "The clinic books Monday to Saturday. Ask which of those days suits." };
      return { service: which, day: when, minutes: SERVICES[which]!.minutes, freeTimes: freeTimes(when, which) };
    }
  }),
  defineTool<{ name: string; phone: string; service: string; day: string; time: string }>({
    name: "book_appointment",
    description: "Books a free time found with find_appointment_slots, for the patient's name and phone number.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "The patient's full name." },
        phone: { type: "string", description: "A phone number to reach them." },
        service: { type: "string", description: "checkup, cleaning or consultation." },
        day: { type: "string", description: "The weekday." },
        time: { type: "string", description: "The time, as 24-hour HH:MM, such as 11:30." }
      },
      required: ["name", "phone", "service", "day", "time"]
    },
    handler({ name, phone, service, day, time }, context) {
      const which = serviceFrom(service);
      const when = dayFrom(day);
      const at = /^(\d{1,2}):(\d{2})$/.exec(String(time).trim());
      const clock = at ? `${at[1]!.padStart(2, "0")}:${at[2]}` : "";
      if (!which || !when || !clock) return { error: "Service, day or time is missing or not understood." };
      if (!String(name).trim() || String(phone).replace(/\D/g, "").length < 7)
        return { error: "A name and a phone number of at least seven digits are needed." };
      if (!freeTimes(when, which).includes(clock))
        return { error: "That time is not free.", freeTimes: freeTimes(when, which) };
      const code = `BK-${nextCode++}`;
      booked.set(`${when} ${which} ${clock}`, { name: String(name), phone: String(phone), code });
      context.log.info("appointment booked", { code, service: which, day: when, time: clock });
      return { booked: true, code, service: which, day: when, time: clock };
    }
  })
]);
