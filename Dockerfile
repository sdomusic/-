FROM python:3.11-slim

WORKDIR /app
COPY server.py index.html ./
RUN mkdir -p /app/data

ENV HOST=0.0.0.0
ENV PORT=8765
ENV DB_PATH=/app/data/workbench.db

EXPOSE 8765
CMD ["python", "server.py"]
