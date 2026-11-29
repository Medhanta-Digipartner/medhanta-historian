# Collector ("edge agent"): reads machines (never writes), buffers on disk, sends to the historian app.
# On the DEMO installation only (HISTORIAN_DEMO=1) it also runs the simulated plant inside this container, on
# 127.0.0.1 here: three machines on OPC UA, Modbus TCP and MQTT/Sparkplug B; no port is published.
# Build context: the repository root.
FROM python:3.12-slim
WORKDIR /srv
COPY edge/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY edge/__init__.py edge/collector.py edge/modbus.py edge/sparkplug.py edge/seed.py edge/run.sh ./edge/
COPY sim/__init__.py sim/plant.py sim/serve.py sim/generate.py ./sim/
RUN mkdir -p /data && chown nobody /data && chmod +x edge/run.sh
USER nobody
VOLUME /data
CMD ["edge/run.sh"]
