"""Light theme for Darresni, made from the dark CSS.
Each rule with a hard-coded colour gets a light twin placed right after it, so the cascade order stays the same.
The twin uses :where([data-theme=light]) so it has the same specificity as the original rule.
Run again any time the CSS changes: old twins are removed first."""
import re,sys,colorsys
MARK_A='/* ===== LIGHT THEME VARIABLES ===== */'
MARK_B='/* ===== END LIGHT THEME VARIABLES ===== */'
W=':where([data-theme=light])'
HTML_CLS=('js','calm','easy','fs-l','fs-xl','hc','ulinks','lv-uni','lv-school','ex-none')
TEXT_PROPS={'color','fill','stroke','caret-color','-webkit-text-fill-color','text-decoration-color','outline-color','-webkit-text-stroke-color'}
SKIP_PROPS={'-webkit-mask-image','mask-image','mask','-webkit-mask'}
COL=re.compile(r'#[0-9a-fA-F]{8}\b|#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b|rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*(?:,\s*[\d.]+\s*)?\)')
def parse(c):
    if c.startswith('#'):
        h=c[1:]
        if len(h)==3:h=''.join(x*2 for x in h)
        return int(h[0:2],16),int(h[2:4],16),int(h[4:6],16),(int(h[6:8],16)/255 if len(h)==8 else None)
    n=[x.strip() for x in c[c.index('(')+1:-1].split(',')]
    return int(n[0]),int(n[1]),int(n[2]),(float(n[3]) if len(n)>3 else None)
def fmt(r,g,b,a):
    r,g,b=[max(0,min(255,int(round(x)))) for x in (r,g,b)]
    if a is None:return '#%02x%02x%02x'%(r,g,b)
    return f'rgba({r},{g},{b},{round(max(0,min(1,a)),3):g})'
def hls(r,g,b):return colorsys.rgb_to_hls(r/255,g/255,b/255)
def rgb(h,l,s):r,g,b=colorsys.hls_to_rgb(h,l,s);return r*255,g*255,b*255
def tx(c,prop,keep_white):
    r,g,b,a=parse(c);h,l,s=hls(r,g,b);A=a if a is not None else 1
    text=prop in TEXT_PROPS
    if min(r,g,b)>=245:
        if text:return c if keep_white else fmt(23,21,46,a)
        if 'shadow' in prop:return fmt(30,24,80,A*0.45)
        if a is None:return c
        return fmt(30,24,80,A*(0.9 if 'border' in prop or prop=='outline' else 0.7))
    if max(r,g,b)<=8 and s<0.6:
        if 'shadow' in prop or prop=='filter':return fmt(40,30,90,A*0.3)
        if text:return c
        return fmt(20,16,50,A*0.45)
    if text:
        if l>0.66:
            if keep_white and s<0.3:return c
            return fmt(*rgb(h,max(0.16,min(0.4,1.08-l)),min(1,s*1.05)),a)
        return c
    if 'shadow' in prop:return fmt(40,30,90,A*0.3) if l<0.3 else c
    if l<0.3:return fmt(*rgb(h,0.985-l*0.5,min(s,0.55)),a)
    return c
def saturated_mid(v):
    if re.search(r'var\(--(p|p3|bad|ok)\)',v):return True
    for m in COL.finditer(v):
        r,g,b,a=parse(m.group(0));h,l,s=hls(r,g,b)
        if s>0.35 and 0.28<l<0.75 and (a is None or a>0.6):return True
    return False
def split_top(s,sep=','):
    out,d,cur=[],0,''
    for ch in s:
        if ch in '([':d+=1
        if ch in ')]':d-=1
        if ch==sep and d==0:out.append(cur);cur=''
        else:cur+=ch
    out.append(cur);return out
def prefix_one(x):
    x=x.strip()
    if x.startswith(':root'):return x[:5]+W+x[5:]
    if x.startswith('html'):return 'html'+W+x[4:]
    m=re.match(r'\[dir="?rtl"?\]',x)
    if m:return x[:m.end()]+W+x[m.end():]
    m=re.match(r'\.([\w-]+)',x)
    if m and (m.group(1) in HTML_CLS or m.group(1).startswith('off-')):return W+x
    return W+' '+x
def decls(body):
    res=[]
    for x in split_top(body,';'):
        if ':' not in x:continue
        k,v=x.split(':',1);res.append((k.strip(),v.strip()))
    return res
def twin(sel,body):
    if W in sel or '.thp-' in sel or '.slide' in sel or '.paper' in sel or '.srcq' in sel or re.search(r'\.pg(?![\w-])',sel):return None
    sel_c=re.sub(r'/\*.*?\*/','',sel,flags=re.S).strip()
    if not sel_c or sel_c.startswith('@') or sel_c in (':root',) or re.match(r'^(from|to|\d+%)',sel_c):return None
    body_c=re.sub(r'/\*.*?\*/','',body,flags=re.S)
    D=decls(body_c);keepw=saturated_mid(' '.join(v for k,v in D if k.startswith('background')))
    new=[]
    for k,v in D:
        if k.startswith('--') or k in SKIP_PROPS:continue
        nv=v
        if k in TEXT_PROPS and 'var(--hi)' in v:nv=v.replace('var(--hi)','var(--hit)')
        if COL.search(nv):nv=COL.sub(lambda m:tx(m.group(0),k,keepw),nv)
        if nv!=v:new.append(f'{k}:{nv}')
    if not new:return None
    return ','.join(prefix_one(x) for x in split_top(sel_c))+'{'+';'.join(new)+'}'
def process(css,depth=0):
    out=[];i=0;n=len(css)
    while i<n:
        # find next '{' skipping comments
        j=i;head_end=None
        while j<n:
            if css.startswith('/*',j):j=css.index('*/',j)+2;continue
            if css[j]=='{':head_end=j;break
            if css[j]=='}':break
            j+=1
        if head_end is None:out.append(css[i:]);break
        head=css[i:head_end];d=0;k=head_end
        while k<n:
            if css.startswith('/*',k):k=css.index('*/',k)+2;continue
            if css[k]=='{':d+=1
            elif css[k]=='}':
                d-=1
                if d==0:break
            k+=1
        body=css[head_end+1:k];hs=re.sub(r'/\*.*?\*/','',head,flags=re.S).strip()
        if hs.startswith('@media') or hs.startswith('@supports'):
            out.append(head+'{'+process(body,depth+1)+'}')
        elif hs.startswith('@'):out.append(css[i:k+1])
        else:
            out.append(css[i:k+1]);t=twin(hs,body)
            if t:out.append(t)
        i=k+1
    return ''.join(out)
def strip_twins(css):
    css=re.sub(r'(?<=[}\n])[^{}]*'+re.escape(W)+r'[^{}]*\{[^{}]*\}','',css)
    if MARK_A in css:css=css[:css.index(MARK_A)]+css[css.index(MARK_B)+len(MARK_B):]
    return css
if __name__=='__main__':
    p=sys.argv[1];s=open(p).read();a=s.index('<style>')+7;b=s.index('</style>')
    base=strip_twins(s[a:b]);css=process(base)
    css=css.rstrip()+'\n'+MARK_A+'\n'+open(sys.argv[2]).read().strip()+'\n'+MARK_B+'\n'
    open(p,'w').write(s[:a]+css+s[b:]);print('twins:',css.count(W))
