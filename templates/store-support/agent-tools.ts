// The store assistant's tools. They run inside the relay. The orders and the catalogue below are sample data:
// replace them with calls to your own store's API (fetch it here, with `context.signal`).
//
// In a project made with create-max-agent this file sits beside the relay's `server/` folder; in the kit's
// `templates/store-support/` it sits two folders below it, which is why the import differs there.
import { defineTool, defineTools } from "../../server/tools/index";

type Order = {
  status: "processing" | "shipped" | "delivered";
  carrier?: string;
  eta?: string;
  deliveredDaysAgo?: number;
};

const ORDERS: Record<string, Order> = {
  "J-2001": { status: "shipped", carrier: "UPS", eta: "Thursday" },
  "J-2002": { status: "delivered", deliveredDaysAgo: 5 },
  "J-2003": { status: "processing", eta: "ships tomorrow" },
  "J-1990": { status: "delivered", deliveredDaysAgo: 45 }
};

const CATALOGUE: Record<string, { priceUsd: number; inStock: number }> = {
  "canvas tote": { priceUsd: 38, inStock: 22 },
  "wool throw": { priceUsd: 89, inStock: 0 },
  "ceramic mug set": { priceUsd: 46, inStock: 7 },
  "linen apron": { priceUsd: 32, inStock: 3 }
};

/** Returns may be started within this many days of delivery. */
const RETURN_DAYS = 30;
const returns = new Map<string, string>();
let nextReturn = 501;

const orderId = (value: unknown) =>
  String(value ?? "")
    .toUpperCase()
    .replace(/\s+/g, "")
    .replace(/^J(\d)/, "J-$1");

export default defineTools([
  defineTool<{ orderId: string }>({
    name: "get_order_status",
    description: "The status and delivery estimate of an order, by its order number, such as J-2001.",
    parameters: {
      type: "object",
      properties: { orderId: { type: "string", description: "The order number, such as J-2001." } },
      required: ["orderId"]
    },
    handler(args) {
      const id = orderId(args.orderId);
      const order = ORDERS[id];
      return order ? { orderId: id, ...order } : { found: false, orderId: id };
    }
  }),
  defineTool<{ product: string }>({
    name: "check_stock",
    description: "The price, and how many are in stock, of a product in the Juniper Goods catalogue.",
    parameters: {
      type: "object",
      properties: { product: { type: "string", description: "The product's name, such as Canvas Tote." } },
      required: ["product"]
    },
    handler({ product }, context) {
      context.log.info("stock lookup", { product });
      const item = CATALOGUE[String(product).toLowerCase().trim()];
      if (!item) return { found: false, catalogue: Object.keys(CATALOGUE) };
      return { found: true, product, ...item };
    }
  }),
  defineTool<{ orderId: string; reason: string }>({
    name: "start_return",
    description: `Starts a return for a delivered order, within ${RETURN_DAYS} days of delivery, and gives a return code.`,
    parameters: {
      type: "object",
      properties: {
        orderId: { type: "string", description: "The order number." },
        reason: { type: "string", description: "Why the shopper is returning it, in their words." }
      },
      required: ["orderId", "reason"]
    },
    handler(args, context) {
      const id = orderId(args.orderId);
      const order = ORDERS[id];
      if (!order) return { error: `There is no order ${id}.` };
      if (order.status !== "delivered")
        return { error: "Only a delivered order can be returned.", status: order.status };
      if ((order.deliveredDaysAgo ?? 0) > RETURN_DAYS)
        return { error: `The ${RETURN_DAYS}-day return window for this order has closed.` };
      if (!String(args.reason ?? "").trim()) return { error: "A reason is needed." };
      const code = returns.get(id) ?? `R-${nextReturn++}`;
      returns.set(id, code);
      context.log.info("return started", { orderId: id, code });
      return { started: true, orderId: id, returnCode: code, instructions: "A prepaid label is on its way by email." };
    }
  })
]);
