import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const window = {};
runInNewContext(readFileSync(new URL("../inventory-view.js", import.meta.url), "utf8"), { window });

export const { categoryFor, productFor, photoUrlFor } = window.KITCHEN_DISPLAY;
