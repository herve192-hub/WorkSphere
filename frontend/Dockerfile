# 
# File: frontend/Dockerfile
# 
# Stage 1: Build the React application ...
FROM node:26.14.0-trixie@sha256:7cac8c49096be811e6fd4b965ace0998580f863837b09ad882cc236c461ac48a AS build


WORKDIR /app

COPY package*.json ./
RUN npm ci --no-audit

COPY . .

# pass API URL at build time ...
ARG REACT_APP_API_URL
ARG CI=false
ENV CI=${CI}
ENV REACT_APP_API_URL=${REACT_APP_API_URL}

RUN npm run build

# Stage 2: Serve the React application with a lightweight web server ...
FROM nginx:1.30.7-alpine3.24@sha256:caf4e1e032a20f9c3c5e28fc7f25ffd768ad8677b4975c54193075997b3a97e3

# Security fixes from Alpine 3.24, pinned to reviewed stable package releases.
# Alpine replaces superseded packages in its release repository. Validate pin
# availability with a --no-cache build; cached layers can hide a removed release.
RUN apk add --no-cache \
    busybox=1.37.0-r32 \
    busybox-binsh=1.37.0-r32 \
    ssl_client=1.37.0-r32 \
    libcrypto3=3.5.10-r0 \
    libssl3=3.5.10-r0 \
    musl=1.2.6-r3 \
    musl-utils=1.2.6-r3 \
    zlib=1.4-r0 \
    brotli-libs=1.2.1-r0 \
    curl=8.23.0-r0 \
    libcurl=8.23.0-r0 \
    libxml2=2.13.9-r5 \
    libxslt=1.1.43-r4 \
    libexpat=2.11.0-r0 \
    libx11=1.8.14-r0 \
    pcre2=10.49-r0 \
    tiff=4.7.2-r0

# Copy the build output to the Nginx HTML directory ...
COPY --from=build /app/build /usr/share/nginx/html

#  copie a basic nginx config to support client-side routing ...
COPY nginx.conf /etc/nginx/conf.d/default.conf

# Nginx needs a writable PID path and cache when its master runs without root.
RUN sed -i '/^user[[:space:]]/d; s|/run/nginx.pid|/tmp/nginx.pid|' /etc/nginx/nginx.conf \
    && chown -R nginx:nginx /var/cache/nginx

USER nginx
EXPOSE 8080


CMD ["nginx", "-g",  "daemon off;"]
