# Build from the project root:  docker build -f server/Dockerfile -t tripboard .
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    HOST=0.0.0.0 \
    PORT=8765 \
    DATA_DIR=/data

RUN useradd --system --uid 10001 --home /app tripboard \
 && mkdir -p /data && chown tripboard /data

WORKDIR /app
COPY --chown=tripboard . /app
# The data directory never ships in the image.
RUN rm -rf /app/data-server /app/.git

USER tripboard
VOLUME ["/data"]
EXPOSE 8765

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD python3 -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8765/api/health', timeout=4).status == 200 else 1)"

STOPSIGNAL SIGTERM
CMD ["python3", "server/tripboard_server.py"]
