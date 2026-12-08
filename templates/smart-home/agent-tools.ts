// The home's tools. They run inside the relay. The home below is simulated, in memory: replace the bodies with
// calls to your hub (Home Assistant's REST API, MQTT, a Zigbee bridge…) and keep the names and parameters.
//
// In a project made with create-max-agent this file sits beside the relay's `server/` folder; in the kit's
// `templates/smart-home/` it sits two folders below it, which is why the import differs there.
import { defineTool, defineTools } from "../../server/tools/index";

const ROOMS = ["living room", "kitchen", "bedroom", "hallway"] as const;
type Room = (typeof ROOMS)[number];

const lights = new Map<Room, { on: boolean; brightness: number }>(
  ROOMS.map((room) => [room, { on: false, brightness: 100 }])
);
const heating = { targetCelsius: 19, currentCelsius: 18.5 };

function roomFrom(value: unknown): Room | undefined {
  const text = String(value ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  if (text.includes("lounge")) return "living room";
  return ROOMS.find((room) => text.includes(room));
}

export default defineTools([
  defineTool<{ room: string; on?: boolean; brightness?: number }>({
    name: "set_light",
    description:
      "Switches a room's lights on or off and sets their brightness in percent. Rooms: living room, kitchen, bedroom, hallway.",
    parameters: {
      type: "object",
      properties: {
        room: { type: "string", description: "The room." },
        on: { type: "boolean", description: "True to switch on, false to switch off. Leave out to keep it as it is." },
        brightness: {
          type: "number",
          minimum: 1,
          maximum: 100,
          description: "Brightness in percent; switches the light on."
        }
      },
      required: ["room"]
    },
    handler({ room, on, brightness }, context) {
      const which = roomFrom(room);
      if (!which) return { error: `There is no room called "${String(room)}".`, rooms: ROOMS };
      const light = lights.get(which)!;
      if (typeof brightness === "number" && Number.isFinite(brightness)) {
        light.brightness = Math.min(100, Math.max(1, Math.round(brightness)));
        light.on = true;
      }
      if (typeof on === "boolean") light.on = on;
      context.log.info("light set", { room: which, ...light });
      return { room: which, ...light };
    }
  }),
  defineTool<{ celsius: number }>({
    name: "set_heating",
    description: "Sets the heating's target temperature for the whole home, in degrees Celsius (10 to 28).",
    parameters: {
      type: "object",
      properties: { celsius: { type: "number", minimum: 10, maximum: 28, description: "The target temperature." } },
      required: ["celsius"]
    },
    handler({ celsius }) {
      const target = Number(celsius);
      if (!Number.isFinite(target) || target < 10 || target > 28)
        return { error: "The heating can be set from 10 to 28 degrees." };
      heating.targetCelsius = Math.round(target * 2) / 2;
      return { ...heating };
    }
  }),
  defineTool<{ room?: string }>({
    name: "home_status",
    description:
      "Which lights are on, and the heating's current and target temperature. Give a room for that room only.",
    parameters: {
      type: "object",
      properties: { room: { type: "string", description: "A room, or leave out for the whole home." } }
    },
    handler({ room }) {
      const which = room === undefined || room === "" ? undefined : roomFrom(room);
      if (room && !which) return { error: `There is no room called "${String(room)}".`, rooms: ROOMS };
      const shown = which ? [which] : ROOMS;
      return { lights: shown.map((name) => ({ room: name, ...lights.get(name)! })), heating: { ...heating } };
    }
  })
]);
