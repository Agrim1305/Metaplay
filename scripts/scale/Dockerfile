# One image for the app instances, the RAWG mock and the load generator.
# Only the files below enter the build context (Dockerfile.dockerignore):
# never .env, so a container can't pick up production settings.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY . .
CMD ["node", "bin/www"]
