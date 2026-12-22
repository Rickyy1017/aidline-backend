
# syntax=docker/dockerfile:1

# -----------------------------------------------
# Base
# -----------------------------------------------
FROM node:22-alpine AS base

WORKDIR /app

ENV NODE_ENV=production


# -----------------------------------------------
# Dependencies
# -----------------------------------------------
FROM base AS dependencies

COPY package*.json ./

# Install all dependencies required for building
RUN npm ci --ignore-scripts


# -----------------------------------------------
# Build
# -----------------------------------------------
FROM dependencies AS build

COPY . .

RUN npm run build


# -----------------------------------------------
# Production dependencies
# -----------------------------------------------
FROM base AS production-dependencies

COPY package*.json ./

RUN npm ci --omit=dev --ignore-scripts \
    && npm cache clean --force


# -----------------------------------------------
# Production runtime
# -----------------------------------------------
FROM base AS runtime

# Copy production dependencies
COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules

# Copy package metadata
COPY --chown=node:node package*.json ./

# Copy compiled application
COPY --from=build --chown=node:node /app/dist ./dist

# Create persistent upload directory
RUN mkdir -p /app/uploads \
    && chown -R node:node /app/uploads

# Run without root privileges
USER node

EXPOSE 4000

# Container health check
HEALTHCHECK \
    --interval=30s \
    --timeout=5s \
    --start-period=10s \
    --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:4000/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

# Start application
CMD ["node", "dist/server.js"]
