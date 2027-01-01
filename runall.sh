#!/bin/bash
cd /workspace/cloudreve
exec env PORT=5200,5201 node authproxy.js
