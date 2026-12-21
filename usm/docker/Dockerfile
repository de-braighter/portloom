# syntax=docker/dockerfile:1
FROM node:24-alpine

WORKDIR /app

COPY docs/usm-architecture ./docs/usm-architecture
COPY usm/package.json ./usm/package.json
COPY usm/node_modules/yaml ./usm/node_modules/yaml
COPY usm/dist/src ./usm/dist/src

COPY usm/docker/package.json ./usm/docker/package.json
COPY usm/docker/node_modules ./usm/docker/node_modules
COPY usm/docker/mission-launchpad.mjs ./usm/docker/mission-launchpad.mjs

WORKDIR /app/usm/docker
ENV NODE_ENV=production
ENV PORT=4321
EXPOSE 4321

CMD ["node", "--disable-warning=ExperimentalWarning", "./mission-launchpad.mjs"]
