# Menggunakan image Alpine yang sangat ringan dan aman
FROM node:20-alpine

# Menginstal dumb-init dan Chromium (beserta font & dependencies) untuk PDF rendering
RUN apk add --no-cache dumb-init chromium nss freetype harfbuzz ca-certificates ttf-freefont

# Environment Variables agar Puppeteer menggunakan Chromium bawaan Alpine
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium-browser

# Set working directory
WORKDIR /app

# Meng-copy file dependensi
COPY package*.json ./

# Menginstal HANYA dependensi production (tanpa devDependencies)
RUN npm ci --omit=dev

# Meng-copy sisa kode sumber
COPY . .

# Mengubah ownership ke user non-root (node) untuk keamanan
RUN chown -R node:node /app

# Beralih ke user non-root
USER node

# Mengekspos port 8080 (standar Cloud Run)
EXPOSE 8080

# Menjalankan aplikasi menggunakan dumb-init
CMD ["dumb-init", "npm", "start"]
