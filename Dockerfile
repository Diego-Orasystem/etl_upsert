FROM node:18

# Crea carpeta dentro del contenedor
WORKDIR /usr/src/app

# Copia los archivos del proyecto
COPY package*.json ./
RUN npm ci --omit=dev

# Copia el resto del código fuente
COPY . .

# Expone el puerto si tu app escucha en uno
EXPOSE 3001

# Comando para iniciar la app (ajusta si usas otro)
CMD ["node", "excelAutoStorage.js"]