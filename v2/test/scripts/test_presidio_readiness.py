import http.client
import unittest
from unittest.mock import patch
from scripts import presidio_readiness as probe


class PresidioReadinessTest(unittest.TestCase):
    def check(self, service, response):
        with patch.object(probe, "request", side_effect=[None, response]) as request:
            result = probe.ready(service)
        self.assertEqual(request.call_count, 2)
        self.assertEqual(request.call_args_list[0].args, ("/health",))
        return result, request.call_args.args

    def test_english_full_span(self):
        ready, args = self.check("analyzer", [probe.EMAIL])
        self.assertTrue(ready)
        self.assertEqual(args, ("/analyze", {"text": probe.TEXT, "language": "en", "score_threshold": 0.4}))
        for result in (None, {}, [], [dict(probe.EMAIL, end=1)], [dict(probe.EMAIL, score=False)],
                       [dict(probe.EMAIL, entity_type="URL")], [probe.EMAIL, None]):
            self.assertFalse(self.check("analyzer", result)[0])

    def test_redaction(self):
        ready, args = self.check("anonymizer", {"text": "<EMAIL_ADDRESS>"})
        self.assertTrue(ready)
        self.assertEqual(args, ("/anonymize", {"text": probe.TEXT, "analyzer_results": [probe.EMAIL]}))
        for result in (None, {}, [], {"text": probe.TEXT}, {"text": ""}, {"text": "<EMAIL_ADDRESS> extra"}):
            self.assertFalse(self.check("anonymizer", result)[0])

    def test_unavailable_service(self):
        for service in ("analyzer", "anonymizer"):
            for failure in (TimeoutError(), http.client.HTTPException(), ValueError()):
                with patch.object(probe, "request", side_effect=failure) as request:
                    self.assertFalse(probe.ready(service))
                    request.assert_called_once_with("/health")
                self.assertFalse(self.check(service, failure)[0])
