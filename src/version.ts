// The version, read from package.json rather than typed twice.
//
// It was hardcoded in two places — the MCP serverInfo and the outbound
// User-Agent — and both silently kept saying 0.1.0 after the package moved to
// 0.1.1. A client asking the server what version it is got a wrong answer, which
// is exactly the kind of thing nobody notices until they are debugging something
// else.
//
// createRequire rather than a JSON import: it needs no resolveJsonModule and no
// assert syntax, and it resolves the same from src/ and from dist/ because
// package.json sits one level above both.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

export const VERSION: string = pkg.version;
