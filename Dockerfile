# Runs the MCP server over stdio.
#
# Built for registries and inspectors that need to start the server and ask it
# what it can do. That introspection has to work with no configuration at all,
# which it does: `inspect_page` needs no API key, so the server starts, answers
# `initialize` and lists all three tools without an environment.
#
# Set SOLVEGATE_API_KEY at run time to enable the two solving tools:
#   docker run -i --rm -e SOLVEGATE_API_KEY=sk_test_... solvegate-mcp

# ---- build ------------------------------------------------------------------
FROM node:22-slim AS build
WORKDIR /app

# Install with the lockfile first so the dependency layer is cached separately
# from the source, which is what makes a rebuild after a code change fast.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Drop dev dependencies — TypeScript and the type packages have no business in
# the runtime image.
RUN npm prune --omit=dev

# ---- runtime ----------------------------------------------------------------
FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

# Run unprivileged. The node image ships a `node` user for exactly this.
USER node

# stdio transport: stdin and stdout ARE the protocol, so nothing may be written
# to stdout that is not a framed message. The server logs failures to stderr for
# that reason.
ENTRYPOINT ["node", "dist/index.js"]
