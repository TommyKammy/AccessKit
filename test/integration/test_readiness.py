import http.client
import unittest
from unittest.mock import patch
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path

spec = spec_from_file_location("probe", Path(__file__).resolve().parents[2] / "integration/presidio/readiness.py")
probe = module_from_spec(spec)
spec.loader.exec_module(probe)


TEXT = ("For readiness checks, send mail to accesskit.ready@example.com "
        "or call +1-202-555-0147. Reference 000-000-0001.")
EMAIL = {"entity_type": "EMAIL_ADDRESS", "start": 35, "end": 62, "score": 1.0}
PHONE = {"entity_type": "PHONE_NUMBER", "start": 71, "end": 86, "score": 1.0}
REDACTED = ("For readiness checks, send mail to <EMAIL_ADDRESS> "
            "or call <PHONE_NUMBER>. Reference 000-000-0001.")


PERSON = {"entity_type": "PERSON", "start": 8, "end": 21, "score": 0.4}


class PresidioReadinessTest(unittest.TestCase):
    def check(self, service, response):
        with patch.object(probe, "request", side_effect=[None, response, [PERSON]]) as request:
            result = probe.ready(service)
        self.assertEqual(request.call_count, 3 if service == "analyzer" and result else 2)
        if request.call_count == 3:
            self.assertEqual(request.call_args.args, ("/analyze", {
                "text": "Contact Alice Johnson", "language": "en", "entities": ["PERSON"], "score_threshold": 0.4,
            }))
        self.assertEqual(request.call_args_list[0].args, ("/health",))
        return result, request.call_args_list[1].args

    def test_english_full_spans(self):
        ready, args = self.check("analyzer", [PHONE, EMAIL, dict(EMAIL, entity_type="URL")])
        self.assertTrue(ready)
        self.assertEqual(args, ("/analyze", {"text": TEXT, "language": "en", "score_threshold": 0.4}))
        for result in (None, {}, [], [EMAIL, PHONE, None], [EMAIL, PHONE, dict(EMAIL, score=False)]):
            self.assertFalse(self.check("analyzer", result)[0])

    def test_both_detections_required(self):
        for required, other in ((PHONE, EMAIL), (EMAIL, PHONE)):
            for incomplete in ([], [other], [dict(required, end=required["end"] - 1)],
                               [dict(required, entity_type="URL")], [dict(required, score=0.39)]):
                self.assertFalse(self.check("analyzer", [other, *incomplete])[0])

    def test_redaction(self):
        ready, args = self.check("anonymizer", {"text": REDACTED})
        self.assertTrue(ready)
        self.assertEqual(args, ("/anonymize", {"text": TEXT, "analyzer_results": [EMAIL, PHONE]}))
        for result in (None, {}, [], {"text": TEXT}, {"text": ""}, {"text": REDACTED + " extra"}):
            self.assertFalse(self.check("anonymizer", result)[0])

    def test_partial_redaction_rejected(self):
        for token, original in (("<EMAIL_ADDRESS>", "accesskit.ready@example.com"),
                                ("<PHONE_NUMBER>", "+1-202-555-0147")):
            self.assertFalse(self.check("anonymizer", {"text": REDACTED.replace(token, original)})[0])

    def test_unavailable_service(self):
        for service in ("analyzer", "anonymizer"):
            for failure in (TimeoutError(), http.client.HTTPException(), ValueError()):
                with patch.object(probe, "request", side_effect=failure) as request:
                    self.assertFalse(probe.ready(service))
                    request.assert_called_once_with("/health")
                self.assertFalse(self.check(service, failure)[0])

    def test_person_required(self):
        for people in ([], [PHONE], [dict(PERSON, start=7)], [dict(PERSON, end=20)],
                       [dict(PERSON, score=0.39)], [PERSON, PERSON], None, TimeoutError()):
            with patch.object(probe, "request", side_effect=[None, [PHONE, EMAIL], people]) as request:
                self.assertFalse(probe.ready("analyzer"))
                self.assertEqual(request.call_count, 3)
