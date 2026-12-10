import os, io, json, base64, uuid
from datetime import datetime, timezone
from flask import Flask, request, jsonify, send_from_directory
from dotenv import load_dotenv
from PIL import Image, ImageOps
import requests
load_dotenv()
app=Flask(__name__,static_folder="static")
app.config["MAX_CONTENT_LENGTH"]=12*1024*1024
PROMPT='Read this Thai or English restaurant receipt. Respond with JSON only: {"restaurant":null,"items":[{"name":"food","qty":1,"total":0}],"subtotal":null,"service_charge":null,"vat":null,"discount":null,"grand_total":null}. Keep printed names. Never invent items. Do not include summary/tax lines in items. Use null when missing.'
@app.get("/")
def index(): return send_from_directory("static","index.html")
@app.get("/health")
def health(): return jsonify(status="ok",databricks_configured=bool(os.getenv("DATABRICKS_SERVER_HOSTNAME") and os.getenv("DATABRICKS_HTTP_PATH")),ocr_configured=bool(os.getenv("GVT_API_KEY")))
@app.post("/api/scan")
def scan():
    key=os.getenv("GVT_API_KEY","").strip()
    if not key:return jsonify(error="OCR ยังไม่ได้ตั้งค่า API key ฝั่งเซิร์ฟเวอร์"),503
    file=request.files.get("receipt")
    if not file:return jsonify(error="กรุณาเลือกรูปใบเสร็จ"),400
    try:
        img=ImageOps.exif_transpose(Image.open(file.stream)).convert("RGB");img.thumbnail((2000,2000));buf=io.BytesIO();img.save(buf,format="JPEG",quality=85)
        url="data:image/jpeg;base64,"+base64.b64encode(buf.getvalue()).decode()
        body={"messages":[{"role":"user","content":[{"type":"text","text":PROMPT},{"type":"image_url","image_url":{"url":url,"detail":"high"}}]}],"response_format":{"type":"json_object"},"max_completion_tokens":4000}
        effort=os.getenv("AICP_REASONING_EFFORT","medium")
        if effort:body["reasoning_effort"]=effort
        endpoint=os.getenv("GVT_ENDPOINT","https://indus.api.michelin.com/aicp-openai-gpt").rstrip("/")
        deployment=os.getenv("AICP_OPENAI_DEPLOYMENT","gpt-6.1-terra-dzs")
        version=os.getenv("AICP_API_VERSION","2024-10-21")
        target=f"{endpoint}/openai/deployments/{deployment}/chat/completions?api-version={version}"
        for _ in range(4):
            r=requests.post(target,json=body,headers={"api-key":key,"X-Gravitee-Api-Key":key},timeout=70)
            if r.status_code==400:
                drop=next((k for k in ("reasoning_effort","response_format","max_completion_tokens") if k in body and k in r.text),None)
                if drop:body.pop(drop);continue
            r.raise_for_status();text=r.json()["choices"][0]["message"]["content"] or ""
            result=json.loads(text[text.index("{"):text.rindex("}")+1]);return jsonify(result)
        return jsonify(error="OCR gateway ไม่รองรับการตั้งค่าคำขอ"),502
    except Exception:
        app.logger.exception("OCR failure")
        return jsonify(error="OCR ไม่สำเร็จ กรุณาลองอีกครั้งหรือเพิ่มเมนูเอง"),502
@app.post("/api/bills")
def save_bill():
    data=request.get_json(silent=True) or {}
    members=data.get("members",[]);items=data.get("items",[])
    if not isinstance(members,list) or not isinstance(items,list) or not members or len(members)>12 or len(items)>100:return jsonify(error="ข้อมูลบิลไม่ถูกต้อง"),400
    if not os.getenv("DATABRICKS_SERVER_HOSTNAME") or not os.getenv("DATABRICKS_HTTP_PATH"):return jsonify(error="ยังไม่ได้ตั้งค่า Databricks backend"),503
    try:
        from databricks import sql
        from databricks.sdk.core import Config
        from databricks.sdk import WorkspaceClient
        # OAuth machine-to-machine via DATABRICKS_CLIENT_ID / DATABRICKS_CLIENT_SECRET, or local auth configured by IT.
        cfg=Config(host="https://"+os.environ["DATABRICKS_SERVER_HOSTNAME"],client_id=os.getenv("DATABRICKS_CLIENT_ID"),client_secret=os.getenv("DATABRICKS_CLIENT_SECRET"))
        def credential_provider():return cfg.authenticate
        with sql.connect(server_hostname=os.environ["DATABRICKS_SERVER_HOSTNAME"],http_path=os.environ["DATABRICKS_HTTP_PATH"],credentials_provider=credential_provider) as conn:
            with conn.cursor() as cur:
                bill_id=str(uuid.uuid4());now=datetime.now(timezone.utc)
                # Minimal initial persistence. Future version will write members/items/shares transactionally.
                cur.execute("INSERT INTO prd_self_service.user_e140547.bills (bill_id, restaurant_name, created_at, subtotal, service_charge, vat, discount, grand_total, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [bill_id,str(data.get("restaurant") or "")[:200],now,float(data.get("subtotal") or 0),float(data.get("service_charge") or 0),float(data.get("vat") or 0),float(data.get("discount") or 0),float(data.get("grand_total") or 0),"draft"])
        return jsonify(bill_id=bill_id, saved=True),201
    except Exception:
        app.logger.exception("Databricks save failure")
        return jsonify(error="บันทึก Databricks ไม่สำเร็จ ตรวจสอบ OAuth และสิทธิ์ Warehouse"),502
if __name__=="__main__":app.run(host="127.0.0.1",port=int(os.getenv("PORT","5000")))
