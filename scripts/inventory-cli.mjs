import { parseArgs } from "node:util";
import { createInventoryStore, StoreValidationError } from "../lib/inventory-store.mjs";

try {
  const { values, positionals: [command, ...extra] } = parseArgs({
    allowPositionals: true,
    options: { "data-dir": { type: "string" }, inventory: { type: "string" } },
  });
  if (!["read", "consume", "restock", "undo"].includes(command) || extra.length ||
      (values.inventory !== undefined && !values.inventory) ||
      (values["data-dir"] !== undefined && !values["data-dir"])) {
    throw new StoreValidationError("Usage: inventory-cli.mjs read|consume|restock|undo [--data-dir DIR] [--inventory PATH]");
  }
  const store = createInventoryStore({ dataDir: values["data-dir"], inventoryPath: values.inventory });
  let result;
  if (command === "read") {
    result = await store.readInventory();
  } else {
    let text = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) text += chunk;
    let input;
    try {
      input = JSON.parse(text);
    } catch {
      throw new StoreValidationError("Expected JSON on stdin");
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new StoreValidationError("Expected a JSON object on stdin");
    }
    result = await store[command](input);
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  console.error(JSON.stringify({
    error: error.code ?? "inventory_error",
    message: error.message,
    status: error.statusCode ?? 400,
    revision: error.revision,
    inventory: error.inventory,
  }));
  process.exitCode = 1;
}
