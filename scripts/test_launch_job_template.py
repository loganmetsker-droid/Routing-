"""Check the on-disk Jobs template and its copy in the customer download."""

import csv
import io
import unittest
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
DOWNLOADS = ROOT / "frontend/public/downloads"
TEMPLATE = DOWNLOADS / "trovan-job-import-template.csv"


class PublicJobTemplateTest(unittest.TestCase):
    def test_two_known_fixture_stops_with_explicit_load_and_no_hazmat(self):
        with (ROOT / "e2e/fixtures/first-fleet-jobs.csv").open(newline="", encoding="utf-8") as stream:
            fixture = list(csv.DictReader(stream))
        with TEMPLATE.open(newline="", encoding="utf-8") as stream:
            reader = csv.DictReader(stream)
            documents = list(reader)
            self.assertEqual(reader.fieldnames, [
                "customerName", "deliveryAddress", "deliveryLat", "deliveryLng", "timeWindowStart",
                "timeWindowEnd", "serviceDuration", "palletCount", "palletLengthIn", "palletWidthIn",
                "palletHeightIn", "palletWeightLb", "hazmatClass",
            ])
        self.assertEqual([doc["customerName"] for doc in documents], ["Synthetic Stop One", "Synthetic Stop Two"])
        self.assertEqual(len(fixture), len(documents))
        for doc, known, weight in zip(documents, fixture, ("70", "80")):
            self.assertIsNone(doc.get(None), "Extra unheaded field: check CSV escaping")
            self.assertEqual({k: doc[k] for k in known}, known)
            self.assertEqual((doc["palletCount"], doc["palletLengthIn"], doc["palletWidthIn"],
                              doc["palletHeightIn"], doc["palletWeightLb"], doc["hazmatClass"]),
                             ("1", "36", "32", "18", weight, ""))

    def test_packaged_template_matches_the_served_file_across_checkout_line_endings(self):
        # Git may convert LF/CRLF, but the ZIP must otherwise contain the exact public file once.
        with zipfile.ZipFile(DOWNLOADS / "trovan-customer-launch-docket-v1.zip") as archive:
            self.assertEqual(archive.namelist().count(TEMPLATE.name), 1)
            with io.TextIOWrapper(archive.open(TEMPLATE.name), encoding="utf-8") as member:
                self.assertEqual(member.read(), TEMPLATE.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
