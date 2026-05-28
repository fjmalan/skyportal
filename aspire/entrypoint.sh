#!/bin/sh
exec /opt/venv/bin/opentelemetry-instrument /opt/venv/bin/python "$@"
