"""In-container readiness probe for the pinned, single-worker Presidio fixtures."""
import http.client
import json
import os
import sys
from contextlib import closing

# An email alone leaves phone metadata unloaded. Include an international
# example and a non-dialable numeric reference to exercise regional matching.
ADDRESS = "accesskit.ready@example.com"
NUMBER = "+1-202-555-0147"
TEXT = f"For readiness checks, send mail to {ADDRESS} or call {NUMBER}. Reference 000-000-0001."
REDACTED = TEXT.replace(ADDRESS, "<EMAIL_ADDRESS>").replace(NUMBER, "<PHONE_NUMBER>")


def expected_span(kind, value):
    start = TEXT.index(value)
    return {"entity_type": kind, "start": start, "end": start + len(value), "score": 1.0}


EXPECTED = [expected_span("EMAIL_ADDRESS", ADDRESS), expected_span("PHONE_NUMBER", NUMBER)]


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
            if not isinstance(spans, list) or not all(map(valid_span, spans)):
                return False
            detected = {(span["entity_type"], span["start"], span["end"]) for span in spans}
            if not all((item["entity_type"], item["start"], item["end"]) in detected for item in EXPECTED):
                return False
            # The Ticket veto uses a narrower PERSON-only query.
            people = request("/analyze", {"text": "Contact Alice Johnson", "language": "en",
                                           "entities": ["PERSON"], "score_threshold": 0.4})
            return (isinstance(people, list) and len(people) == 1 and valid_span(people[0])
                    and people[0]["entity_type"] == "PERSON"
                    and people[0]["start"] == 8 and people[0]["end"] == 21)
        if service == "anonymizer":
            result = request("/anonymize", {"text": TEXT, "analyzer_results": EXPECTED})
            return isinstance(result, dict) and result.get("text") == REDACTED
    except (OSError, http.client.HTTPException, ValueError):
        # Docker keeps healthcheck output. Do not print payloads or response bodies.
        return False
    return False


if __name__ == "__main__":
    sys.exit(0 if len(sys.argv) == 2 and ready(sys.argv[1]) else 1)
