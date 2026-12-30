import { useAppEnvironmentStore } from '@/stores/app-environment-store'
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import {vi,it,expect,beforeEach} from 'vitest';
import {AppDeploymentControl} from '../AppDeploymentControl';
const mocks=vi.hoisted(()=>({getApp:vi.fn(),listEnvironmentRequests:vi.fn(),listEnvironmentDeployments:vi.fn(),getGitHead:vi.fn(),undeployApp:vi.fn(),refreshApp:vi.fn(),syncApp:vi.fn(),deploy:vi.fn()}));
vi.mock('@/lib/backend/provider',()=>({getBackend:()=>({apps:{...mocks,undeployEnvironment:mocks.undeployApp}})}));
vi.mock('@/stores/apps-store',()=>({appsCacheKey:()=> 'account',useAppsStore:(s:any)=>s(mocks)}));
vi.mock('@/lib/apps/app-deploy-prompt',()=>({requestAgentDeploy:(...args:unknown[])=>mocks.deploy(...args)}));
vi.mock('react-i18next',()=>({useTranslation:()=>({t:(_key:string,fallback:string)=>fallback})}));
const row:any={id:'a',environmentMode:'legacy',name:'App',fcStatus:'live',canManageDeployment:true};
beforeEach(()=>{vi.clearAllMocks();mocks.getApp.mockResolvedValue(row);mocks.undeployApp.mockResolvedValue(true);});
it('asks confirmation and only sends undeploy after approval',async()=>{
 render(<AppDeploymentControl app={row}/>);await waitFor(()=>expect(screen.getByRole('button',{name:'卸载部署'})).toBeEnabled());
 fireEvent.click(screen.getByRole('button',{name:'卸载部署'}));expect(mocks.undeployApp).not.toHaveBeenCalled();
 expect(screen.getAllByText(/代码、会话、数据库和上传文件会保留/).length).toBeGreaterThan(0);
 fireEvent.click(screen.getByRole('button',{name:'确认卸载'}));await waitFor(()=>expect(mocks.undeployApp).toHaveBeenCalledWith('a'));
});
it('does not expose uninstall to a non-admin',async()=>{
 mocks.getApp.mockResolvedValue({...row,canManageDeployment:false});render(<AppDeploymentControl app={{...row,canManageDeployment:false}}/>);
 await waitFor(()=>expect(mocks.getApp).toHaveBeenCalled());expect(screen.queryByRole('button',{name:'卸载部署'})).toBeNull();
});
it('shows accepted as running and failed cleanup as retryable with steps',async()=>{
 const failed={...row,fcStatus:'uninstall_failed',undeployOperation:{status:'failed',steps:{function:{status:'failed',error:'AccessDenied'}}}};
 mocks.getApp.mockResolvedValue(failed);render(<AppDeploymentControl app={failed}/>);
 expect(await screen.findByText('AccessDenied')).toBeInTheDocument();expect(screen.getByRole('button',{name:'重试清理'})).toBeEnabled();
});

it.each(['awaiting_build','uninstalling'])('disables conflicting uninstall in %s',async fcStatus=>{
 const app={...row,fcStatus};mocks.getApp.mockResolvedValue(app);render(<AppDeploymentControl app={app}/>);
 expect(await screen.findByRole('button',{name:'卸载部署'})).toBeDisabled();
});

it('synchronizes authoritative completion to the app list', async () => {
 const finished={...row,fcStatus:'uninstalled'};
 mocks.getApp.mockResolvedValue(finished);
 render(<AppDeploymentControl app={{...row,fcStatus:'uninstalling'}}/>);
 await waitFor(()=>expect(mocks.syncApp).toHaveBeenCalledWith(finished));
});

it('offers normal redeployment instead of a disabled uninstall after cleanup', async () => {
 const app={...row,fcStatus:'uninstalled',undeployOperation:{steps:{function:{status:'succeeded'}}}};
 mocks.getApp.mockResolvedValue(app);render(<AppDeploymentControl app={app}/>);
 expect(await screen.findByRole('button',{name:'重新部署'})).toBeEnabled();
 expect(screen.queryByRole('button',{name:'卸载部署'})).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'重新部署'}));
 expect(mocks.deploy).toHaveBeenCalledWith(expect.objectContaining({id:'a'}));
 expect(screen.getByText('查看清理详情')).toBeInTheDocument();
});

it('keeps the scoped undeploy failure visible across a successful poll until retry', async () => {
  const app = { ...row, environmentMode: 'multi', appEnvironmentId: 'target' }
  mocks.getApp.mockResolvedValue(app)
  mocks.undeployApp.mockRejectedValueOnce(new Error('private'))
  render(<AppDeploymentControl app={app} />)
  fireEvent.click(await screen.findByRole('button', { name: '卸载部署' }))
  fireEvent.click(screen.getByRole('button', { name: '确认卸载' }))
  await waitFor(() => expect(mocks.getApp.mock.calls.length).toBeGreaterThan(1))
  expect(await screen.findByRole('alert')).toHaveTextContent('尚未确认下线结果')
  expect(screen.queryByText('private')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '卸载部署' }))
  fireEvent.click(screen.getByRole('button', { name: '确认卸载' }))
  await waitFor(() => expect(mocks.refreshApp).toHaveBeenCalled())
  expect(screen.queryByRole('alert')).toBeNull()
})

it('shows accepted cleanup after losing the scoped POST response', async () => {
  const app = { ...row, environmentMode: 'multi', appEnvironmentId: 'target' }
  mocks.getApp.mockResolvedValue(app)
  mocks.undeployApp.mockImplementationOnce(async () => {
    mocks.getApp.mockResolvedValue({ ...app, fcStatus: 'uninstalling' })
    throw new Error('lost response')
  })
  render(<AppDeploymentControl app={app} />)
  fireEvent.click(await screen.findByRole('button', { name: '卸载部署' }))
  fireEvent.click(screen.getByRole('button', { name: '确认卸载' }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  // The dialog closes on POST failure before the scoped readback resolves.
  expect(await screen.findByText('卸载中…')).toBeInTheDocument()
  expect(screen.queryByText(/下线请求失败|尚未确认下线结果/)).toBeNull()
  expect(mocks.undeployApp).toHaveBeenCalledTimes(1)
})

it('reports one unknown outcome if both submission and readback fail', async () => {
  const app = { ...row, environmentMode: 'multi', appEnvironmentId: 'target' }
  mocks.getApp.mockResolvedValue(app)
  mocks.undeployApp.mockImplementationOnce(async () => {
    mocks.getApp.mockRejectedValue(new Error('offline'))
    throw new Error('lost response')
  })
  render(<AppDeploymentControl app={app} />)
  fireEvent.click(await screen.findByRole('button', { name: '卸载部署' }))
  fireEvent.click(screen.getByRole('button', { name: '确认卸载' }))
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('暂时无法确认卸载状态'))
  expect(screen.getByRole('button', { name: '卸载部署' })).toBeDisabled()
  expect(mocks.undeployApp).toHaveBeenCalledTimes(1)
})

const selected = {...row,environmentMode:'multi',appEnvironmentId:'test',canManageDeployment:false}
const live = {appEnvironmentId:'test',attemptId:'one',status:'succeeded',generation:'1',serving:true,
  branch:'main',gitCommitSha:'a'.repeat(40),releaseId:'release',manifestDigest:'sha256:'+'c'.repeat(64),
  artifactDigest:'sha256:'+'b'.repeat(64),createdAt:'2026-12-29T00:00:00Z'}
const history = {appId:'a',appEnvironmentId:'test',name:'Test',branch:'main',bindingRevision:'3',
  servingAttempt:live,items:[{...live,attemptId:'two',generation:'2',status:'failed',serving:false,gitCommitSha:null,
    manifestDigest:null,artifactDigest:null}],nextCursor:'two'}
const pin = {appId:'a',appEnvironmentId:'test',branch:'main',bindingRevision:'3',commitSha:'d'.repeat(40)}
it('shows reader scoped HEAD and off-page live evidence, clearing everything after pagination revocation',async()=>{
  mocks.getApp.mockResolvedValue(selected)
  mocks.getGitHead.mockResolvedValue({sourcePin:pin,branch:pin.branch,sha:pin.commitSha})
  mocks.listEnvironmentDeployments.mockResolvedValueOnce(history).mockRejectedValueOnce(new Error('private'))
  render(<AppDeploymentControl app={selected} compact/>)
  expect(await screen.findByText(/Test/)).toBeInTheDocument()
  expect(screen.getByText(/dddddddd/)).toBeInTheDocument()
  expect(screen.getByText(/aaaaaaaa/)).toBeInTheDocument()
  expect(screen.getByText(/sha256:bbbbbbbb/)).toBeInTheDocument()
  expect(screen.getByText('提交编号不同，无法确认源码是否一致')).toBeInTheDocument()
  expect(screen.getByText('失败')).toBeInTheDocument()
  expect(screen.getByText('无法完整比较')).toBeInTheDocument()
  expect(screen.queryByRole('button',{name:'卸载部署'})).toBeNull()
  fireEvent.click(screen.getByText('加载更多'))
  await waitFor(()=>expect(screen.queryByText(/aaaaaaaa/)).toBeNull())
  expect(mocks.listEnvironmentDeployments).toHaveBeenLastCalledWith({appId:'a',appEnvironmentId:'test'},'two')
  expect(screen.queryByText(/private|dddddddd/)).toBeNull()
})
it('suppresses an old target and an unverified HEAD after switching environments',async()=>{
  let finish!: (value:unknown)=>void
  const pending = new Promise(resolve=>{finish=resolve})
  mocks.getApp.mockResolvedValue(selected)
  mocks.getGitHead.mockResolvedValue({sourcePin:pin,branch:pin.branch,sha:pin.commitSha})
  mocks.listEnvironmentDeployments.mockReturnValueOnce(pending).mockResolvedValueOnce({
    ...history,name:'Second',appEnvironmentId:'second',items:[],servingAttempt:null,nextCursor:null,
  })
  const view=render(<AppDeploymentControl app={selected}/>)
  await waitFor(()=>expect(mocks.listEnvironmentDeployments).toHaveBeenCalled())
  const second={...selected,appEnvironmentId:'second'}
  mocks.getApp.mockResolvedValue(second)
  view.rerender(<AppDeploymentControl app={second}/>)
  expect(await screen.findByText(/Second/)).toBeInTheDocument()
  finish(history)
  await pending
  expect(screen.queryByText(/Test|aaaaaaaa|dddddddd/)).toBeNull()
})

it('retains the page when Git is unavailable, including an incomplete legacy serving attempt',async()=>{
  mocks.getApp.mockResolvedValue(selected)
  mocks.getGitHead.mockRejectedValueOnce(new Error('private'))
  mocks.listEnvironmentDeployments.mockResolvedValueOnce({
    ...history,servingAttempt:{...live,manifestDigest:null},items:[],nextCursor:null,
  })
  render(<AppDeploymentControl app={selected} compact/>)
  expect(await screen.findByText('无法完整比较')).toBeInTheDocument()
  expect(screen.getByText(/aaaaaaaa/)).toBeInTheDocument()
  expect(screen.queryByText(/private|提交不同/)).toBeNull()
})

it('uses the new serving pointer when loading older history after uninstall',async()=>{
  mocks.getApp.mockResolvedValue(selected)
  mocks.getGitHead.mockResolvedValue({sourcePin:pin,branch:pin.branch,sha:pin.commitSha})
  mocks.listEnvironmentDeployments.mockResolvedValueOnce(history)
    .mockResolvedValueOnce({...history,servingAttempt:null,items:[{...live,serving:false}],nextCursor:null})
  render(<AppDeploymentControl app={selected} compact/>)
  fireEvent.click(await screen.findByText('加载更多'))
  expect(await screen.findByText('暂无在服部署')).toBeInTheDocument()
  expect(screen.queryByText('提交编号不同，无法确认源码是否一致')).toBeNull()
  expect(screen.getByText('失败')).toBeInTheDocument()
  expect(screen.getByText('成功')).toBeInTheDocument()
})

it('marks only the serving generation when a later release failed', async () => {
  mocks.getApp.mockResolvedValue(selected)
  mocks.getGitHead.mockResolvedValue(null)
  mocks.listEnvironmentDeployments.mockResolvedValueOnce({ ...history, items: [...history.items, live] })
  render(<AppDeploymentControl app={selected} compact />)
  const current = await screen.findByRole('listitem', { current: true })
  expect(current).toHaveTextContent('#1')
  expect(current).toHaveTextContent('在服')
  expect(current).not.toHaveTextContent('#2')
  const evidence = current.querySelector('details')
  expect(evidence).not.toBeNull()
  expect(evidence?.open).toBe(false)
  expect(evidence).toHaveTextContent('sha256:bbbbbbbb')
  fireEvent.click(evidence!.querySelector('summary')!)
  expect(evidence?.open).toBe(true)
})

it('refreshes the scoped overview actions together with the release history', async () => {
  const app = { ...selected, teamId: 'team' }
  const refresh = vi.spyOn(useAppEnvironmentStore.getState(), 'refreshObserved')
  try {
    mocks.getApp.mockResolvedValue(app)
    mocks.getGitHead.mockResolvedValue(pin)
    mocks.listEnvironmentDeployments.mockResolvedValue(history)
    render(<AppDeploymentControl app={app} compact />)
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    expect(refresh).toHaveBeenCalledWith({ accountKey: 'account', teamId: 'team', appId: 'a' })
  } finally {
    refresh.mockRestore()
  }
})

it.each(['same', 'different', 'other release', 'unavailable'])('compares only matching promotion trees: %s', async mode => {
  const treeSha = 'e'.repeat(40)
  mocks.getApp.mockResolvedValue(selected)
  mocks.getGitHead.mockResolvedValue({ sourcePin: { ...pin, treeSha }, branch: pin.branch, sha: pin.commitSha })
  mocks.listEnvironmentDeployments.mockResolvedValueOnce(history)
  const request = {
    appId: 'a', appEnvironmentId: 'test', kind: 'promotion', state: 'released',
    releaseId: mode === 'other release' ? 'other' : live.releaseId,
    snapshot: { targetBranch: pin.branch, commitSha: live.gitCommitSha, artifactDigest: live.artifactDigest,
      treeSha: mode === 'different' ? 'f'.repeat(40) : treeSha },
  }
  if (mode === 'unavailable') mocks.listEnvironmentRequests.mockRejectedValueOnce(new Error('private'))
  else mocks.listEnvironmentRequests.mockResolvedValueOnce({ items: [request] })
  render(<AppDeploymentControl app={selected} compact/>)
  expect(await screen.findByText(mode === 'same' ? '分支源码与在服版本一致' :
    mode === 'different' ? '分支源码与在服版本不同' : '提交编号不同，无法确认源码是否一致')).toBeVisible()
  expect(screen.getByText(/aaaaaaaa/)).toBeVisible()
})
