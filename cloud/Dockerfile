FROM python:3.13-slim
WORKDIR /service
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt && useradd --create-home --uid 10001 phasta
COPY api.py auth.py database.py storage.py lap_exchange.py ./
COPY migrations/ ./migrations/
USER phasta
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
CMD ["sh", "-c", "exec uvicorn api:create_app --factory --host 0.0.0.0 --port \"${PORT:-8000}\" --no-access-log"]
