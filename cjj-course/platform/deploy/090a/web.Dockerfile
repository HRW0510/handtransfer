FROM node:22-bookworm-slim AS build
WORKDIR /web
COPY platform/web/package.json platform/web/package-lock.json ./
RUN npm ci
COPY platform/web/index.html platform/web/tsconfig.json platform/web/vite.config.ts ./
COPY platform/web/src ./src
RUN VITE_CLASSROOM_MODE=persistent-development npm run build

FROM nginx:stable-alpine
COPY platform/deploy/090a/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /web/dist/ /usr/share/nginx/html/
