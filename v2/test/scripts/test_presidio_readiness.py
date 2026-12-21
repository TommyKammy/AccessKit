import http.client
import unittest
from unittest.mock import patch
from scripts import presidio_readiness as probe


TEXT = ("For readiness checks, send mail to accesskit.ready@example.com "
        "or call +1-202-555-0147. Reference 000-000-0001.")
EMAIL = {"entity_type": "EMAIL_ADDRESS", "start": 35, "end": 62, "score": 1.0}
PHONE = {"entity_type": "PHONE_NUMBER", "start": 71, "end": 86, "score": 1.0}
REDACTED = ("For readiness checks, send mail to <EMAIL_ADDRESS> "
            "or call <PHONE_NUMBER>. Reference 000-000-0001.")


class PresidioReadinessTest(unittest.TestCase):
    def check(self, service, response):
        with patch.object(probe, "request", side_effect=[None, response]) as request:
            result = probe.ready(service)
        self.assertEqual(request.call_count, 2)
        self.assertEqual(request.call_args_list[0].args, ("/health",))
        return result, request.call_args.args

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
