const workspace = document.querySelector('#workspace');
const status = document.querySelector('#status');
const error = document.querySelector('#error');
const logout = document.querySelector('#logout');
const roles = {preparer:'Preparer', approver:'Approver', staff:'Support operator'};
let review, timer, pending = false, generation = 0;

function node(tag, text = '') {
  const item = document.createElement(tag);
  item.textContent = text;
  return item;
}
function button(label, handler) {
  const item = node('button',label);
  item.type = 'button';
  item.onclick = () => run(handler);
  return item;
}
function field(label, type = 'text', value = '') {
  const wrapper = node('label',type === 'checkbox' ? '' : label);
  const input = node('input');
  input.type = type;
  input.required = true;
  input.value = value;
  input.autocomplete = 'off';
  wrapper.append(input);
  if (type === 'checkbox') wrapper.append(label);
  return [wrapper,input];
}
function form(title, label, fields, handler) {
  const section = node('form');
  const submit = node('button', label);
  submit.type = 'submit';
  if (title) section.append(node('h2',title));
  section.append(...fields.map(([wrapper])=>wrapper),submit);
  section.onsubmit = event=>{
    event.preventDefault();
    run(handler);
  };
  workspace.append(section);
}
function reset(message) {
  generation++;
  clearTimeout(timer);
  review = null;
  logout.hidden = true;
  status.textContent = message;
  workspace.replaceChildren(node('h1','Staff sign-in'),node('p','Use the one-time code from the local WorkOS simulator. Real accounts are not connected.'));
  const code = field('Simulated WorkOS code','password');
  form('', 'Sign in', [code], async ()=>{
    const value = code[1].value;
    code[1].value = '';
    await show(await request({action:'login',code:value}));
  });
}
async function request(data) {
  const stamp = generation;
  const response = await fetch('/operation',{method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify(data), cache:'no-store',redirect:'error'});
  const result = await response.json();
  if (!response.ok || stamp !== generation) throw Error('Denied');
  return result;
}
const act = (action, extra={})=>request({action,digest:review.digest,...extra});
async function run(handler) {
  if (pending) return;
  pending = true;
  error.textContent = '';
  document.querySelectorAll('button').forEach(b=>{b.disabled=true;});
  workspace.setAttribute('aria-busy','true');
  try {
    await handler();
  } catch {
    if (review?.closing) {
      showClosing();
      return;
    }
    const loggedIn = Boolean(review);
    error.textContent = loggedIn ? 'Could not confirm the result. Refresh to check the record before retrying.' :
      'Sign-in failed. Request a new simulated code.';
    if (loggedIn) {
      review.active = false;
      workspace.replaceChildren(node('h1','Access not confirmed'),button('Refresh',refresh));
    } else {
      reset('Sign in again or clear the previous session.');
      logout.hidden = false;
    }
    error.focus();
  } finally {
    document.querySelectorAll('button').forEach(b=>{b.disabled=false;});
    workspace.setAttribute('aria-busy','false');
    pending = false;
  }
}
function schedule(deadline) {
  clearTimeout(timer);
  timer = setTimeout(()=>{
    reset('Access expired. This rehearsal is closed.');
    logout.hidden = false;
  },Math.max(0,deadline-Date.now()));
}
function details(pairs) {
  const list = node('dl');
  for (const [name,value] of pairs) list.append(node('dt',name),node('dd',value));
  workspace.append(list);
}
async function refresh() {
  const data = await request({action:'review'});
  if (data.signedOut) return reset('');
  await show(data);
}
function showClosing() {
  workspace.replaceChildren(node('h1','Exit not confirmed'),button('Retry end access',endAccess));
  error.textContent = 'Access is blocked. Retry to verify the exit receipt.';
}
async function endAccess() {
  review.closing = true;
  review.active = false;
  workspace.replaceChildren(node('h1','Ending access'));
  if (!(await act('end')).closed) throw Error('Unconfirmed exit');
  await signOut('Access ended.');
}
async function show(data) {
  review = data;
  logout.hidden = false;
  schedule(Math.min(data.closes,data.decisionExpires ?? data.closes));
  if (data.closing) return showClosing();
  status.textContent = roles[data.role]+' · Access ends '+new Date(data.closes).toLocaleTimeString();
  workspace.replaceChildren(node('h1',data.role==='staff' ? 'Fleet support' : 'First owner enrollment'));
  if (data.role==='staff') {
    if (data.active) return support();
    workspace.append(node('p',data.fleet+' · Only five audited corrections are available. Enrollment must be complete.'));
    const reason = field('Reason for access');
    reason[1].minLength = 10;
    reason[1].maxLength = 500;
    form('', 'Open workspace',[reason,field('Confirm time-limited access to this fleet','checkbox')],async()=>{
      const result = await act('start',{reason:reason[1].value,confirmed:true});
      schedule(result.expires);
      await refresh();
    });
    return;
  }
  const steps = {new:'Not submitted',prepared:'Waiting for a second person',approved:'Approved for enrollment',
    applied:'Owner enrolled',revoked:'Request revoked'};
  workspace.append(node('p',steps[data.status]),button('Refresh',refresh));
  details([['Fleet',data.fleet],['Owner',data.owner.email],['WorkOS user',data.owner.id],
    ['Organization',data.owner.organizationId],['Order',data.order],['Prepared by',data.preparer],
    ['Approver',data.approver],['Recovery owner',data.recovery],['Review ID',data.digest],
    ...(data.decisionReceipt ? [['Decision receipt',data.decisionReceipt],
      ['Decision expires',new Date(data.decisionExpires).toLocaleTimeString()]] : []),
    ...(data.receipt ? [['Receipt',data.receipt]] : [])]);
  const evidence = node('details');
  evidence.append(node('summary','Review evidence'));
  workspace.append(evidence);
  details([['Request',data.request],['Order digest',data.orderHash],['Revision',data.revision],['Source digest',data.candidateHash]]);
  evidence.append(workspace.lastChild);
  const next = data.role==='preparer' ? {new:['prepare','Submit for approval'],approved:['execute','Enroll owner']} :
    {prepared:['approve','Approve enrollment']};
  if (next[data.status]) {
    const [action,label] = next[data.status];
    form('',label,[field('I verified this owner, order and fleet','checkbox')],async()=>{
      await act(action,{confirmed:true,expectedReceipt:data.decisionReceipt});
      await refresh();
    });
  }
  if (['prepared','approved'].includes(data.status)) workspace.append(button('Revoke request',async()=>{
    if (!window.confirm('Revoke this enrollment request?')) return;
    await act('revoke',{confirmed:true,expectedReceipt:data.decisionReceipt});
    await refresh();
  }));
}

async function support() {
  // This desk only serves the single-record synthetic exercise. Never guess a
  // target or silently omit a record if the exercise shape changes.
  const one = rows => {
    if (rows.length !== 1) throw Error('Unexpected fixture');
    return rows[0];
  };
  const {organization} = await act('readOrganizationProfile');
  if (organization.slug !== review.fleet) throw Error('Wrong fleet');
  const customer = one((await act('readRecentCustomers')).customers);
  const job = one((await act('readRecentJobs')).jobs);
  const route = one((await act('readRecentRoutes')).routes);
  const driver = one((await act('readRecentDrivers')).drivers);
  const exceptions = (await act('readUnresolvedExceptions')).exceptions;
  const edit = (title, label, fields, action, recordId, body) => {
    const reviewLabel = {renameCustomer:'Review customer name',correctCustomerContact:'Review contact',
      renameJobCustomer:'Review job label',assignInitialRouteDriver:'Review assignment',
      acknowledgeException:'Review acknowledgment'};
    form(title,reviewLabel[action],fields,async()=>{
      const {id,changes} = await act('preview',{recordId,correction:action,body:body()});
      status.textContent = roles[review.role]+' · Access ends '+new Date(review.closes).toLocaleTimeString();
      const heading = node('h1','Review correction');
      heading.tabIndex = -1;
      workspace.replaceChildren(heading,node('p',organization.name+' · '+title));
      details([['Record',recordId],...changes.flatMap(([key,before,after])=>
        [[key+' now',before ?? 'Not set'],[key+' after',after ?? 'Not set']])]);
      const confirm = field('Confirm: '+label,'checkbox');
      form('', 'Apply correction',[confirm],async()=>{
        if (!confirm[1].checked) return;
        await act(action,{recordId,confirmed:true,proposalId:id});
        await refresh();
        status.textContent = 'Saved · '+status.textContent;
      });
      workspace.append(button('Cancel',refresh),button('End access',endAccess));
      heading.focus();
    });
  };
  workspace.append(node('p',organization.name+' · All reads and changes are audited.'),
    button('End access',endAccess),button('Refresh',refresh));
  const name = field('Customer name','text',customer.name);
  edit('Customer','Save customer name',[name],'renameCustomer',customer.id,
    ()=>({expectedName:customer.name,name:name[1].value.trim()}));
  const contact = button('View contact',async()=>{
    const {customer:c} = await act('readCustomerContact',{recordId:customer.id});
    const email = field('Email','email',c.email ?? ''), phone = field('Phone','tel',c.phone ?? '');
    email[1].required = c.email !== null;
    phone[1].required = c.phone !== null;
    edit('Contact','Save contact',[email,phone],'correctCustomerContact',customer.id,
      ()=>({expectedEmail:c.email,expectedPhone:c.phone,email:email[1].value.trim() || null,phone:phone[1].value.trim() || null}));
    contact.replaceWith(workspace.lastChild);
    email[1].focus();
  });
  workspace.append(contact);
  const label = field('Job customer label','text',job.customerName);
  edit('Unstarted job','Save job label',[label],'renameJobCustomer',job.id,
    ()=>({expectedRevision:job.revision,expectedCustomerName:job.customerName,customerName:label[1].value.trim()}));
  const driverName = driver.firstName+' '+driver.lastName;
  if (!route.driverId) edit('Route '+route.id.slice(0,8)+' · '+driverName,'Assign initial driver',[],
    'assignInitialRouteDriver',route.id,()=>({expectedUpdatedAt:route.updatedAt,driverId:driver.id}));
  else workspace.append(node('p',route.driverId===driver.id ? 'Assigned to '+driverName : 'Driver already assigned'));
  if (!exceptions.length) workspace.append(node('p','No open exceptions.'));
  for (const ex of exceptions) {
    if (ex.status==='OPEN') edit('Exception · '+ex.code,'Acknowledge exception',[],
      'acknowledgeException',ex.id,()=>({expectedRevision:ex.revision}));
    else workspace.append(node('p','Exception acknowledged'));
  }
}
async function signOut(message) {
  try {
    const result = await request({action:'logout'});
    if (result.expired) message = 'Signed out after expiry. Verify the session record.';
  } catch {
    // Recover a lost logout response without repeating any mutation.
    const state = await request({action:'review'}).catch(()=>null);
    if (state?.signedOut) return reset('Signed out.');
    if (review?.active) {
      review.closing = true;
      review.active = false;
      return showClosing();
    }
    reset('Exit not confirmed. Verify revocation before restarting.');
    logout.hidden = false;
    return;
  }
  reset(message);
}
logout.onclick = ()=>run(()=>signOut('Signed out.'));
error.tabIndex = -1;
window.addEventListener('pagehide',()=>reset('Session hidden.'));
window.addEventListener('pageshow',event=>{ if (event.persisted) window.location.reload(); });
function checkAccess() {
  if (!review || pending || review.closing) return;
  if (review.active) run(()=>act('checkAvailability'));
  else if (review.role !== 'staff') run(async()=>{
    const data = await request({action:'review'});
    if (data.signedOut) reset('Signed out.');
    else if (data.status !== review.status || data.decisionReceipt !== review.decisionReceipt) await show(data);
  });
}
window.setInterval(checkAccess,10000);
document.addEventListener('visibilitychange',()=>{
  if (document.visibilityState === 'visible') checkAccess();
});
// Rehydrate from the HttpOnly session only. Do not repeat any mutation.
run(refresh);
