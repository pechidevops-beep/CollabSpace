FROM nginx:1.27-alpine

RUN mkdir -p /var/cache/nginx/api
COPY nginx.conf /etc/nginx/nginx.conf

EXPOSE 80

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:80/gateway/health >/dev/null 2>&1 || exit 1
