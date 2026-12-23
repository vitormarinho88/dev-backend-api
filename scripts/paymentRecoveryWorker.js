import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import mongoose from "mongoose";
import { dueEvents, processEvent } from "../src/app/services/paymentEvents.js";
import { requirePaymentIndexes } from "../src/app/services/paymentIndexes.js";
import {
  dueOrders,
  recoverOrder,
} from "../src/app/services/paymentRecovery.js";
import { stripe } from "../src/config/stripe.js";

export async function runBatch() {
  if (!stripe) throw new Error("Invalid Stripe configuration");
  await requirePaymentIndexes();
  const events = await dueEvents(12);
  const orders = await dueOrders(25 - events.length);
  const jobs = [
    ...orders.map((order) => () => recoverOrder(order)),
    ...events.map((row) => () => processEvent(row)),
  ];
  let failures = 0;
  async function run() {
    while (jobs.length) {
      const task = jobs.shift();
      try {
        await task();
      } catch {
        failures++;
      }
    }
  }
  await Promise.all(Array.from({ length: 3 }, run));
  return { orders: orders.length, events: events.length, failures };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { default: database } = await import("../src/database/index.js");
  try {
    await database.mongooseConnection;
    const once = process.argv.includes("--once");
    for (;;) {
      try {
        console.log(await runBatch());
      } catch {
        console.error("Recovery batch unavailable");
        if (once) process.exitCode = 1;
      }
      if (once) break;
      await sleep(60_000);
    }
  } catch {
    console.error("Payment recovery unavailable");
    process.exitCode = 1;
  } finally {
    await Promise.all([mongoose.disconnect(), database.connection.close()]);
  }
}
