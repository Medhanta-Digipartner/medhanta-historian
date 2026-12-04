# ML worker: internal Docker network only, no database, no internet, CPU only. Stateless JSON API (models come back
# as JSON for the app to store, never pickles). Build context: this folder.
FROM python:3.12-slim
WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY __init__.py app.py features.py golden.py importance.py mspc.py pdm.py soft.py spc.py ./ml/
USER nobody
EXPOSE 8000
CMD ["uvicorn", "ml.app:app", "--host", "0.0.0.0", "--port", "8000"]
