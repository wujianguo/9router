"""CI-only smoke test: isolated fake state, never production credentials or paid inference."""
import os,sys,tempfile,secrets,subprocess,time,json,urllib.request,urllib.error,http.cookiejar,re,http.client
from pathlib import Path
program=Path(sys.argv[1]).resolve();work=Path(tempfile.mkdtemp(prefix='edits-smoke-',dir=os.environ.get('RUNNER_TEMP')))
password=secrets.token_hex(32);env=os.environ.copy();env.update(DATA_DIR=str(work/'data'),JWT_SECRET=secrets.token_hex(48),INITIAL_PASSWORD=password,PORT='20129',HOSTNAME='127.0.0.1',NODE_ENV='production')
log=open(work/'server.log','w');proc=subprocess.Popen(['node',str(program/'app/custom-server.js')],env=env,stdout=log,stderr=log)
jar=http.cookiejar.CookieJar();client=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar));base='http://127.0.0.1:20129';key=None;keyid=None

def request(path,body=None,method='GET',auth=False,raw=None,content_type='application/json'):
 headers={'User-Agent':'9router-owner-ci-edits-smoke','Content-Type':content_type}
 if auth:headers['Authorization']='Bearer '+key
 data=raw if raw is not None else json.dumps(body).encode() if body is not None else None
 q=urllib.request.Request(base+path,data=data,headers=headers,method=method)
 try:
  with client.open(q,timeout=10) as r:return r.status,r.read(),r.headers
 except urllib.error.HTTPError as e:return e.code,e.read(),e.headers
try:
 for _ in range(100):
  if proc.poll() is not None:raise RuntimeError('bundle exited before ready')
  try:
   if request('/api/health')[0]==200:break
  except OSError:pass
  time.sleep(.25)
 else:raise RuntimeError('bundle readiness timeout')
 assert request('/api/auth/login',{'password':password},'POST')[0]==200
 c,body,_=request('/api/keys',{'name':'ci-only-edits-smoke'},'POST');assert c==201;created=json.loads(body);key=created['key'];keyid=created['id']
 for route in ['/v1/images/edits','/api/v1/images/edits']:
  c,body,h=request(route,{},'POST');assert c==401 and 'json' in h.get('Content-Type','')
  c,body,h=request(route,{},'POST',auth=True);assert c==400 and b'image' in body and 'json' in h.get('Content-Type','')
  assert request(route,None,'POST',auth=True,raw=b'{')[0]==400
  assert request(route,{'mask':None},'POST',auth=True)[0]==400
  data='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  assert request(route,{'model':'ci-missing-provider/model','prompt':'synthetic CI only','image':data},'POST',auth=True)[0]==400
 assert request('/v1/images/generations',{},'POST',auth=True)[0]==400
 # Exercise actual chunked HTTP only inside CI, with no Content-Length.
 conn=http.client.HTTPConnection('127.0.0.1',20129,timeout=15)
 conn.putrequest('POST','/api/v1/images/edits');conn.putheader('Authorization','Bearer '+key);conn.putheader('Content-Type','application/json');conn.putheader('Transfer-Encoding','chunked');conn.endheaders()
 block=b'x'*(1024*1024)
 try:
  for _ in range(25):conn.send(b'100000\r\n'+block+b'\r\n')
  conn.send(b'0\r\n\r\n')
 except (BrokenPipeError,ConnectionResetError):pass
 response=conn.getresponse();assert response.status==413;response.read();conn.close()
 c,html,_=request('/login');assert c==200
 refs=set(re.findall(r'(?:src|href)="(/_next/static/[^"?]+)',html.decode()));assert refs
 for ref in refs:
  c,asset,h=request(ref);assert c==200 and 'text/html' not in h.get('Content-Type','')
 assert request('/api/keys/'+keyid,method='DELETE')[0]==200;keyid=None
 assert request('/api/auth/logout',{},'POST')[0]==200;jar.clear()
 print(json.dumps({'bundleSmoke':'passed','aliases':2,'actualChunkedLimit':413,'staticReferences':len(refs),'realUpstreamRequests':0}))
finally:
 if keyid:
  try:request('/api/keys/'+keyid,method='DELETE')
  except Exception:pass
 key=None;password=None;proc.terminate()
 try:proc.wait(timeout=10)
 except subprocess.TimeoutExpired:proc.kill();proc.wait()
 log.close()
