FROM python:3.11-slim

RUN apt-get update && apt-get install -y --no-install-recommends tzdata \
    && ln -snf /usr/share/zoneinfo/Asia/Shanghai /etc/localtime \
    && echo "Asia/Shanghai" > /etc/timezone \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY server.py index.html ./
RUN mkdir -p /app/data

ENV TZ=Asia/Shanghai
ENV HOST=0.0.0.0
ENV PORT=8765
ENV DB_PATH=/app/data/workbench.db

EXPOSE 8765
CMD ["python", "server.py"]
