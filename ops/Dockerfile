FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/db/migrations ./db/migrations
COPY package.json ./
# the folder shared with the bundled collector (a named volume takes this owner at its first mount)
RUN mkdir -p /edge-share && chown node /edge-share
ENV EDGE_SHARE=/edge-share
USER node
EXPOSE 3000
CMD ["node", "dist/server/index.js"]
