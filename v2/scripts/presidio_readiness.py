"""In-container readiness probe for the pinned, single-worker Presidio fixtures."""
import http.client
import json
import os
import sys
from contextlib import closing

# Exercise the default English recognizers, including their first-use initialization.
TEXT = "accesskit.ready@example.com"
EMAIL = {"entity_type": "EMAIL_ADDRESS", "start": 0, "end": len(TEXT), "score": 1.0}


def request(path, payload=None):
    with closing(http.client.HTTPConnection("127.0.0.1", int(os.environ["PORT"]), timeout=2)) as conn:
        if payload is None:
            conn.request("GET", path)
        else:
            conn.request("POST", path, json.dumps(payload), {"Content-Type": "application/json"})
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError("unexpected status")
        if payload is not None:
            return json.load(response)


def valid_span(span):
    return (
        isinstance(span, dict) and isinstance(span.get("entity_type"), str)
        and bool(span["entity_type"].strip())
        and type(span.get("start")) is int and type(span.get("end")) is int
        and 0 <= span["start"] < span["end"] <= len(TEXT)
        and type(span.get("score")) in (float, int) and 0.4 <= span["score"] <= 1
    )


def ready(service):
    try:
        request("/health")
        if service == "analyzer":
            spans = request("/analyze", {"text": TEXT, "language": "en", "score_threshold": 0.4})
            return isinstance(spans, list) and all(map(valid_span, spans)) and any(
                span["entity_type"] == "EMAIL_ADDRESS" and span["start"] == 0 and span["end"] == len(TEXT)
                for span in spans
            )
        if service == "anonymizer":
            result = request("/anonymize", {"text": TEXT, "analyzer_results": [EMAIL]})
            return isinstance(result, dict) and result.get("text") == "<EMAIL_ADDRESS>"
    except (OSError, http.client.HTTPException, ValueError):
        # Docker keeps healthcheck output. Do not print payloads or response bodies.
        return False
    return False


if __name__ == "__main__":
    sys.exit(0 if len(sys.argv) == 2 and ready(sys.argv[1]) else 1)
