FROM node:20-alpine

WORKDIR /app
COPY package.json server.js ./

# Runs as root (UID 0) inside a read-only, cap-dropped container so it can
# connect to srw-rw---- 0:0 /var/run/docker.sock on Docker Desktop / Linux hosts.
EXPOSE 2375
CMD ["node", "server.js"]
