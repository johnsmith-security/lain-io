# The Breaking bot (tools/breaking-bot.ts). Build: tools/breaking/build.sh, then this image.
# The bundle holds the bot, the Lain IO db client and the news code; only Gun is installed here.
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY dist/breaking.cjs dist/
USER node
ENV NODE_ENV=production BREAKING_STATE=/data/breaking-state.json
CMD ["node", "dist/breaking.cjs"]
