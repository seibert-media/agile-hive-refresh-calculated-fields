/**
 * Entry of the single executable application, which runs the script with an installed browser.
 *
 * @see ../build-executable.ts
 */
import { run } from "./refresh-calculated-fields.ts";

void run("chrome");
