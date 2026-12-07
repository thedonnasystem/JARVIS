import json,gzip,base64,sys,os
S=os.path.dirname(os.path.abspath(__file__))
tpl=open(S+'/template.html','rb').read()
APP_GZ=base64.b64encode(gzip.compress(tpl,9,mtime=0)).decode()
catalog=[
 dict(id='rec',short='Answers every call 24/7 and books the appointment',n='AI receptionist',st='Demo',price='$100/mo + per-minute',src='Zo, Mikey, Mos BBQ, AutoWa, Royal',what='Answers every call 24/7, books into the shop\'s own calendar (Setmore, booking link), never says closed, hands the call to the owner for quotes or when asked.',self='Donna\'s demo line and the live "test me" Donna on the website'),
 dict(id='app',short='Calls, bookings and orders in one place',n='Owner app',st='Demo',price='Included',src='Mos BBQ, every client',what='Call summaries, bookings and orders in one place. Take over a call, turn Donna on or off.',self='This HQ'),
 dict(id='ord',short='Takes phone orders and texts when ready',n='Phone orders',st='Demo',price='Restaurant add-on',src='Mos BBQ',what='Takes orders from the full menu (website, Uber, Skip, Square prices), texts "ready in X minutes", handles changes and cancels, reservations.',self='Not needed'),
 dict(id='rev',short='Texts a review link after the visit',n='Review engine',st='Demo',price='Add-on, any business',src='Mos BBQ',what='About an hour after the visit, texts a review link. Happy customers go to Google.',self='Google reviews from Donna clients'),
 dict(id='crm',short='Lead pipeline with automatic follow-ups',n='AI CRM',st='Demo',price='CRM plan',src='AutoWa, Royal, mortgage broker',what='Branded lead pipeline, automatic follow-ups, every call logged as a lead or booking, AI that never forgets.',self='Donna\'s own sales pipeline'),
 dict(id='spd',short='Calls new inquiries back in seconds',n='Speed-to-lead caller',st='Planned',price='Premium add-on',src='Royal, energy client',what='Calls a new inquiry back within seconds, qualifies and books. Only people who asked to be contacted. On/off from the app.',self='Calling back Donna.AI form leads'),
 dict(id='txt',short='Text campaigns to people who opted in',n='Text campaigns',st='Demo',price='Add-on + per text',src='Mortgage broker',what='Owner-controlled text campaigns (e.g. to realtors or past customers who agreed), billed per text.',self='Re-engaging past leads who opted in'),
 dict(id='bot',short='Facebook and website chat that books',n='Chatbots',st='Planned',price='Add-on',src='Royal, AutoWa',what='Facebook Messenger and website chat that answers and books.',self='Chat on Donna.AI that books audits'),
 dict(id='ads',short='Turns content into Meta ads that convert',n='Ad system',st='Planned',price='Ads plan',src='Brow artist, mortgage broker, insurance pilot',what='Turns the owner\'s content into reel ads, suggests what to film next, runs Meta ads and tests against a baseline.',self='Running Donna\'s own $200/week ads'),
 dict(id='hire',short='Ads to scored applicants to interviews',n='Recruiting funnel',st='Built (pilot)',price='Recruiting plan',src='Insurance pilot',what='Ads to landing page to scored applicants to booked interviews, compliance checks on every ad.',self='Recruiting Donna\'s commission setters'),
 dict(id='set',short="Books appointments from the client's own leads",n='Outbound appointment setter',st='Building',price='Custom quote',src='Energy client',what='Runs the client\'s script on their own consented leads, qualifies, books, collects bill photos.',self='Not used: no AI cold calls'),
 dict(id='bill',short='Base price plus usage, card on file',n='Usage billing',st='Planned',price='How every plan bills',src='Mortgage broker, Mos BBQ, Alex',what='Base price plus per-minute and per-text charges above cost. Card on file before go-live.',self='Getting paid without chasing')]
clients=[
 dict(name='Zo Barbershop',short='Zo',contact='Zo',what='AI receptionist',status='Demo live',base=100,usage=True,min=300,mods=['rec','app','bill'],up=['rev','txt'],next='Send the offer, get his Setmore API key, card on file'),
 dict(name='MA Studio (Mikey)',short='Mikey',contact='Mikey',what='AI receptionist',status='Blocked',base=100,usage=True,min=300,mods=['rec','app','bill'],up=['rev'],next='Solve the landline (he can\'t forward it)'),
 dict(name='Mos BBQ',short='Mos BBQ',contact='Mobeen',what='Receptionist + orders',status='Demo paused',base=100,usage=True,min=900,fixed=10,mods=['rec','ord','app','rev','bill'],up=['txt'],next='Follow up Thu/Fri 2:00-2:30 pm, before they open'),
 dict(name='AutoWa Customs (Ibro)',short='AutoWa',contact='Ibro',what='CRM + receptionist + chatbot',status='Demo live',base=250,usage=False,min=300,fixed=25,mods=['rec','crm','app','bot'],up=['spd','rev','txt'],next='Get his own number for quote transfers'),
 dict(name='Royal Coatings (Abdel)',short='Royal',contact='Abdel',what='CRM + receptionist + chatbot + calling',status='Demo live',base=300,usage=False,min=600,fixed=40,mods=['rec','crm','app','bot','spd'],up=['rev','ads'],next='Send the offer'),
 dict(name='Alex',short='Alex',contact='Alex',what='Product to confirm',status='Offer not sent',base=500,usage=True,min=600,fixed=20,mods=[],up=['rec','crm'],next='Confirm what Alex is getting'),
 dict(name='Mortgage broker',short='Mortgage',contact='',what='CRM + texts + calls',status='Offer not sent',base=200,usage=True,min=200,fixed=22,mods=['crm','txt','app','bill'],up=['ads','spd'],next='Send the offer'),
 dict(name='Brow artist',short='Brows',contact='',what='Ad system',status='Offer not sent',base=250,usage=False,min=0,fixed=55,mods=['ads'],up=['rec','rev'],next='Run the 1-week head-to-head test vs her own ads'),
 dict(name='Insurance agency (pilot)',short='Insurance',contact='',what='Recruiting + ads + CRM',status='Pilot',base=0,usage=False,min=0,mods=['hire','ads','crm'],up=[],next='Agree success definition, price after the pilot, end date'),
 dict(name='Energy setter client',short='Energy',contact='',what='Outbound appointment setter',status='Building',base=0,usage=True,min=0,mods=['set'],up=[],next='Confirm the 300 leads agreed to be contacted, then test')]
engine=[
 dict(n='Website form leads come in',what='Every Donna.AI form becomes a lead with consent recorded',cmd='DONNA_INBOUND'),
 dict(n='Drafts replies, briefs and follow-ups',what='You approve each one in Telegram',cmd='DONNA_AUTODRAFT'),
 dict(n='Finds prospects daily',what='Local businesses with their own contact page; skips any site that says no solicitation',cmd='DONNA_PROSPECTING'),
 dict(n='Reads replies',what='A reply stops the follow-ups; unsubscribes are honoured everywhere',cmd='DONNA_REPLIES'),
 dict(n='Rebooks missed bookings',what='Cancelled or no-show Cal.com bookings get a rebook draft',cmd='Cal.com key'),
 dict(n='Chases proposals and stuck deals',what='Unanswered proposals get a follow-up; stuck deals listed',cmd='/donna stuck'),
 dict(n='Won, intake, referral intro, lost',what='Close a deal, onboard the client, ask for an intro, log a loss',cmd='/donna won · intake · intro · lost'),
 dict(n='A phone agent per client',what='Creates the client\'s Retell agent; pause, resume or cancel when they stop paying',cmd='/donna agent · /donna client'),
 dict(n='Monthly client reports',what='Calls answered and bookings, drafted for your approval',cmd='automatic'),
 dict(n='Weekly content',what='Videos and images drafted Monday 9 am for your approval',cmd='DONNA_CONTENT'),
 dict(n='Payment links',what='Stripe link for an invoice (optional, restricted key)',cmd='/invoices link'),
 dict(n='Setup checklist',what='Shows exactly which switch is missing',cmd='/donna setup')]
switchon=['Railway keys: RETELL_API_KEY, CALCOM_API_KEY, RESEND_API_KEY (needs an email domain)','Mailing address that is not your home: /setaddress donna <P.O. box>','Activate the Donna office','Pick sending mode: auto within limits, or approve each','I flip the switches and run a test with everything going only to you']
demos=[
 dict(client='Royal',n='Royal Coatings OS',what='CRM + receptionist + chatbot',url='https://royal-coatings-os-production.up.railway.app'),
 dict(client='AutoWa',n='AutoWa Customs OS',what='CRM + receptionist',url='https://autowa-customs-os-production.up.railway.app'),
 dict(client='Zo',n='Zo receptionist app',what='Receptionist demo',url='https://donna-receptionist-demos-production.up.railway.app/zo'),
 dict(client='Mikey',n='MA Studio app',what='Receptionist demo',url='https://donna-receptionist-demos-production.up.railway.app/mikey'),
 dict(client='Mortgage',n='Mortgage broker app',what='CRM + texts + calls demo',url='https://donna-receptionist-demos-production.up.railway.app/mortgage'),
 dict(client='Mos BBQ',n='Mos BBQ owner app',what='Orders, calls, sold out',url='https://mos-bbq-app-production.up.railway.app/app'),
 dict(n='Donna.AI website',what='Revenue leak calculator + free audit (still set to Private)',url='https://donna-ai-solutions.netlify.app')]
warn=['Mos BBQ owner app has no password (demo mode) and shows customer names and phone numbers. Lock it before it goes live.','Client demo apps show sample numbers. Never present them as a client\'s real results.']
hq=dict(slug='hq',kind='hq',gated=True,hq=dict(rate=0.25,cost=0.14,
 terms=['First month free','No setup fee','6-month minimum','Card on file before go-live','Price holds 3 days'],
 steps=['Offer sent','Said yes','Agreement signed','Card on file','Number / system live','Billing date set'],
 clients=clients,catalog=catalog,engine=engine,switchon=switchon,demos=demos,warn=warn,
 tasks=['Send offers to Zo, Royal and the mortgage broker (Clients tab, Copy offer)','Pick your per-minute rate: 20c or 25c (cost is about 14c)','Get a card on file before any number goes live','Lock the Mos BBQ owner app with a password','Make the Donna.AI site public (Netlify)','Get Ibro\'s own number for quote transfers','Confirm what Alex is getting','Solve Mikey\'s landline']))
out=dict(APP_GZ=APP_GZ,CONFIGS=json.dumps({'hq':hq},separators=(',',':')),DEFAULT='hq',NCH='0')
json.dump(out,open(S+'/hq_vars.json','w'))
print('APP_GZ',len(APP_GZ),'CONFIGS',len(out['CONFIGS']))
