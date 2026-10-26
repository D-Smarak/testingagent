FROM docker.io/library/node@sha256:2dd9a4f758e173b65fee15388f7706af6fb01ef50cf7a2c0538711d67a6981ae
RUN npm install --global npm@12.2.1 --ignore-scripts && npm cache clean --force
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/coordinator/package.json apps/coordinator/package.json
COPY apps/dashboard/package.json apps/dashboard/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY packages/worker/package.json packages/worker/package.json
COPY packages/integrations/package.json packages/integrations/package.json
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build
ENV HOST=0.0.0.0 PORT=18401 TESTINGAGENT_ROOT=/app
EXPOSE 18401
CMD ["node", "dist/coordinator.js"]
