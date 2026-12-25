FROM node:20-alpine

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4173

WORKDIR /app

COPY --chown=node:node package.json server.mjs index.html ./

USER node

EXPOSE 4173

CMD ["node", "server.mjs"]
