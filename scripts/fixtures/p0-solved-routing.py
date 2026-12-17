"""P0 only: run the real optimizer against a fixed depot/stop/depot road-table fixture."""
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread
from urllib.parse import unquote, urlsplit

import uvicorn


class Table(BaseHTTPRequestHandler):
    def do_GET(self):
        # OSRM expects lon,lat. Only the two synthetic directed edges exist.
        depot, stop = "-90.199000,38.627000", "-90.201000,38.635000"
        if unquote(urlsplit(self.path).path) != f"/table/v1/driving/{depot};{stop};{depot}":
            self.send_error(404)
            return
        body = json.dumps({
            "code": "Ok",
            "distances": [[0, 1100, 0], [1300, 0, 1300], [0, 1100, 0]],
            "durations": [[0, 90, 0], [110, 0, 110], [0, 90, 0]],
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    with HTTPServer(("127.0.0.1", 0), Table) as table:
        os.environ["ROUTING_MATRIX_BASE_URL"] = f"http://127.0.0.1:{table.server_port}"
        Thread(target=table.serve_forever, daemon=True).start()
        uvicorn.run("app.main:app", host="0.0.0.0", port=8000)
