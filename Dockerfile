# Use official Node.js runtime as base image
FROM node:18-alpine

# Install better-sqlite3 dependencies
RUN apk add --no-cache python3 make g++

# Set working directory in container
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install the exact production versions checked by the deployment audit.
RUN npm ci --omit=dev --no-audit --fetch-timeout=600000

# Copy application files
COPY . .

# Expose port 3000
EXPOSE 3000

# Start the application
CMD ["npm", "start"]
