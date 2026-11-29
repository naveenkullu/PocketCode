import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { GitHubAppConfig } from "../server/index.js";
import { createGitHubInstallationToken } from "../auth/github-app-auth.js";
import type { WorkspaceService } from "../workspaces/workspace-service.js";
import { RepositoryBranchError, RepositoryBranchService } from "./repository-branch-service.js";

const API = "https://api.github.com";
const API_VERSION = "2022-11-28";

export class GitHubPublishingError extends Error {
  constructor(readonly code: string, readonly statusCode: number) { super(code); }
}

interface PublishOperation {
  id: string;
  workspace_id: string;
  user_id: string;
  idempotency_key: string;
  expected_head_sha: string;
  proposal_ids_json: string;
  deltas_json: string;
  status: string;
  commit_sha: string | null;
}

interface Delta { path: string; originalContent: string | null; content: string | null }

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class GitHubPublishingService {
  private readonly inFlight = new Map<string, Promise<{operationId:string;commitSha:string;proposalCount:number}>>();

  constructor(
    private readonly database: Database.Database,
    private readonly workspaces: WorkspaceService,
    private readonly branches: RepositoryBranchService,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private operation(workspaceId: string, userId: string, key: string): PublishOperation | undefined {
    return this.database.prepare(`SELECT * FROM workspace_publish_operations
      WHERE workspace_id=? AND user_id=? AND idempotency_key=?`).get(workspaceId,userId,key) as PublishOperation | undefined;
  }

  private async request(target: { owner: string; name: string }, token: string, route: string,
    method = "GET", body?: unknown): Promise<{ status: number; body: unknown }> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${API}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.name)}${route}`, {
        method,
        headers: {
          Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": API_VERSION,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new GitHubPublishingError("github_unavailable",503);
    }
    let data: unknown = null;
    try { data = await response.json(); } catch { /* Some GitHub errors have no JSON body. */ }
    return { status: response.status, body: data };
  }

  private classify(status: number): GitHubPublishingError {
    if (status === 403 || status === 422) return new GitHubPublishingError("github_permission_denied",403);
    if (status === 404 || status === 401) return new GitHubPublishingError("github_resource_not_found",409);
    if (status === 409) return new GitHubPublishingError("github_publish_conflict",409);
    if (status === 429) return new GitHubPublishingError("github_rate_limited",429);
    return new GitHubPublishingError("github_unavailable",503);
  }

  private async json(target: { owner: string; name: string }, token: string, route: string,
    method = "GET", body?: unknown): Promise<Record<string, unknown>> {
    const result = await this.request(target,token,route,method,body);
    if (result.status < 200 || result.status >= 300) throw this.classify(result.status);
    if (!record(result.body)) throw new GitHubPublishingError("github_invalid_response",502);
    return result.body;
  }

  private async getHead(target: { owner: string; name: string }, branch: string, token: string): Promise<string> {
    const body = await this.json(target,token,`/git/ref/heads/${encodeURIComponent(branch)}`);
    if (!record(body.object) || typeof body.object.sha !== "string" || !/^[a-f\d]{40,64}$/i.test(body.object.sha)) {
      throw new GitHubPublishingError("github_invalid_response",502);
    }
    return body.object.sha;
  }

  private async markConflict(operation: PublishOperation): Promise<never> {
    this.database.prepare(`UPDATE workspace_publish_operations SET status='conflict',error_code='github_publish_conflict',updated_at=? WHERE id=?`)
      .run(new Date().toISOString(),operation.id);
    throw new GitHubPublishingError("github_publish_conflict",409);
  }

  private complete(operation: PublishOperation, userId: string, workspaceId: string, commitSha: string) {
    const proposalIds = JSON.parse(operation.proposal_ids_json) as string[];
    const workspace = this.database.prepare("SELECT repository_id,source_commit_sha FROM workspaces WHERE id=? AND user_id=?")
      .get(workspaceId,userId) as {repository_id:string;source_commit_sha:string}|undefined;
    if(!workspace)throw new GitHubPublishingError("workspace_not_found",404);
    const now=new Date().toISOString();
    const updateProposals=this.database.prepare(`UPDATE workspace_changes SET published_at=?,published_commit_sha=?
      WHERE id=? AND workspace_id=? AND user_id=? AND status='approved' AND published_at IS NULL`);
    const complete=this.database.transaction(()=>{
      for(const id of proposalIds)updateProposals.run(now,commitSha,id,workspaceId,userId);
      this.database.prepare("UPDATE workspaces SET source_commit_sha=? WHERE id=? AND user_id=?")
        .run(commitSha,workspaceId,userId);
      const branchUpdate=this.database.prepare(`UPDATE repository_branches SET head_commit_sha=?,updated_at=?
        WHERE user_id=? AND repository_id=? AND head_commit_sha IN (?,?) AND status='active'`)
        .run(commitSha,now,userId,workspace.repository_id,operation.expected_head_sha,commitSha);
      if(branchUpdate.changes!==1){
        const current=this.database.prepare("SELECT head_commit_sha FROM repository_branches WHERE user_id=? AND repository_id=?")
          .get(userId,workspace.repository_id) as {head_commit_sha:string|null}|undefined;
        if(current?.head_commit_sha!==commitSha)throw new GitHubPublishingError("github_publish_recovery_required",503);
      }
      this.database.prepare(`UPDATE workspace_publish_operations SET status='complete',commit_sha=?,updated_at=? WHERE id=?`)
        .run(commitSha,now,operation.id);
    });
    complete();
    return { operationId:operation.id,commitSha,proposalCount:proposalIds.length };
  }

  publish(userId:string,workspaceId:string,key:string,config:GitHubAppConfig):Promise<{operationId:string;commitSha:string;proposalCount:number}>{
    const lockKey=`${userId}:${workspaceId}:${key}`;
    const running=this.inFlight.get(lockKey);
    if(running)return running;
    const pending=this.publishOnce(userId,workspaceId,key,config);
    this.inFlight.set(lockKey,pending);
    void pending.finally(()=>{if(this.inFlight.get(lockKey)===pending)this.inFlight.delete(lockKey);}).catch(()=>{});
    return pending;
  }

  private async publishOnce(userId:string,workspaceId:string,key:string,config:GitHubAppConfig):Promise<{operationId:string;commitSha:string;proposalCount:number}> {
    let operation=this.operation(workspaceId,userId,key);
    if(operation?.status==="complete"){
      if(!operation.commit_sha)throw new GitHubPublishingError("github_publish_recovery_required",503);
      return {operationId:operation.id,commitSha:operation.commit_sha,proposalCount:(JSON.parse(operation.proposal_ids_json) as string[]).length};
    }
    if(operation?.status==="conflict")throw new GitHubPublishingError("github_publish_conflict",409);
    if(operation?.status==="failed")throw new GitHubPublishingError(operation.error_code??"github_unavailable",503);
    if(operation?.status==="creating_commit"||operation?.status==="recovery_required"){
      this.database.prepare("UPDATE workspace_publish_operations SET status='recovery_required',updated_at=? WHERE id=?")
        .run(new Date().toISOString(),operation.id);
      throw new GitHubPublishingError("github_publish_recovery_required",503);
    }

    const info=this.workspaces.getInfo(workspaceId,userId);
    const branch=await this.branches.getForWorkspace(userId,info.repositoryId,config);
    if(branch.connection.featureBranch!==info.branchRef)throw new GitHubPublishingError("repository_branch_mismatch",409);
    const expected=operation?.expected_head_sha??info.commitSha;
    if(!expected)throw new GitHubPublishingError("github_publish_conflict",409);
    if(operation?.status!=="remote_ready"&&branch.connection.headCommitSha!==expected){
      if(operation){this.database.prepare("UPDATE workspace_publish_operations SET status='conflict',error_code='github_publish_conflict',updated_at=? WHERE id=?")
        .run(new Date().toISOString(),operation.id);}
      throw new GitHubPublishingError("github_publish_conflict",409);
    }

    if(!operation){
      const publication=this.workspaces.approvedPublication(workspaceId,userId);
      if(!publication.deltas.length)throw new GitHubPublishingError("no_publishable_changes",409);
      const now=new Date().toISOString();
      const id=randomUUID();
      this.database.prepare(`INSERT INTO workspace_publish_operations
        (id,workspace_id,user_id,repository_id,branch_ref,idempotency_key,expected_head_sha,proposal_ids_json,deltas_json,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?, 'prepared',?,?)`).run(id,workspaceId,userId,info.repositoryId,info.branchRef,key,expected,JSON.stringify(publication.proposalIds),JSON.stringify(publication.deltas),now,now);
      operation=this.operation(workspaceId,userId,key)!;
    }

    const installation=this.database.prepare("SELECT installation_id AS id FROM repository_branches WHERE user_id=? AND repository_id=?")
      .get(userId,info.repositoryId) as {id:string}|undefined;
    if(!installation)throw new GitHubPublishingError("repository_branch_unavailable",409);
    let token:string;
    try { token=await createGitHubInstallationToken(installation.id,config,this.fetchImpl,{contents:"write"}); }
    catch { throw new GitHubPublishingError("github_permission_denied",403); }
    const target={owner:branch.connection.owner,name:branch.connection.repositoryName};
    if(operation.status==="remote_ready"){
      if(!operation.commit_sha)return this.markConflict(operation);
      const head=await this.getHead(target,branch.connection.featureBranch,token);
      if(head===operation.commit_sha)return this.complete(operation,userId,workspaceId,operation.commit_sha!);
      if(head!==operation.expected_head_sha)return this.markConflict(operation);
      await this.updateRef(target,branch.connection.featureBranch,token,operation);
      return this.complete(operation,userId,workspaceId,operation.commit_sha!);
    }

    try {
      const head=await this.getHead(target,branch.connection.featureBranch,token);
      if(head!==operation.expected_head_sha)return this.markConflict(operation);
      const commit=await this.json(target,token,`/git/commits/${encodeURIComponent(head)}`);
      if(!record(commit.tree)||typeof commit.tree.sha!=="string")throw new GitHubPublishingError("github_invalid_response",502);
      const tree=await this.json(target,token,`/git/trees/${encodeURIComponent(commit.tree.sha)}?recursive=1`);
      if(!Array.isArray(tree.tree)||tree.truncated===true)throw new GitHubPublishingError("repository_tree_unavailable",503);
      const oldEntries=new Map<string,Record<string,unknown>>();
      for(const item of tree.tree)if(record(item)&&typeof item.path==="string")oldEntries.set(item.path,item);
      const deltas=JSON.parse(operation.deltas_json) as Delta[];
      const entries=[] as Array<{path:string;mode:string;type:"blob";sha:string|null}>;
      for(const delta of deltas){
        const old=oldEntries.get(delta.path);
        if(old&&old.mode!=="100644"&&old.mode!=="100755")throw new GitHubPublishingError("unsupported_git_file_mode",409);
        if(delta.content===null){entries.push({path:delta.path,mode:"100644",type:"blob",sha:null});continue;}
        const blob=await this.json(target,token,"/git/blobs","POST",{content:Buffer.from(delta.content,"utf8").toString("base64"),encoding:"base64"});
        if(typeof blob.sha!=="string"||!/^[a-f\d]{40,64}$/i.test(blob.sha))throw new GitHubPublishingError("github_invalid_response",502);
        entries.push({path:delta.path,mode:old?.mode==="100755"?"100755":"100644",type:"blob",sha:blob.sha});
      }
      const newTree=await this.json(target,token,"/git/trees","POST",{base_tree:commit.tree.sha,tree:entries});
      if(typeof newTree.sha!=="string"||!/^[a-f\d]{40,64}$/i.test(newTree.sha))throw new GitHubPublishingError("github_invalid_response",502);
      const claimed=this.database.prepare("UPDATE workspace_publish_operations SET status='creating_commit',updated_at=? WHERE id=? AND status='prepared'")
        .run(new Date().toISOString(),operation.id);
      if(claimed.changes!==1)throw new GitHubPublishingError("github_publish_in_progress",409);
      operation.status="creating_commit";
      const created=await this.json(target,token,"/git/commits","POST",{
        message:`PocketCode: publish ${deltas.map(item=>item.path).slice(0,5).join(", ")}${deltas.length>5?", …":""}`,
        tree:newTree.sha,parents:[operation.expected_head_sha],
      });
      if(typeof created.sha!=="string"||!/^[a-f\d]{40,64}$/i.test(created.sha))throw new GitHubPublishingError("github_invalid_response",502);
      this.database.prepare(`UPDATE workspace_publish_operations SET status='remote_ready',commit_sha=?,updated_at=? WHERE id=?`)
        .run(created.sha,new Date().toISOString(),operation.id);
      operation=this.operation(workspaceId,userId,key)!;
      await this.updateRef(target,branch.connection.featureBranch,token,operation);
      return this.complete(operation,userId,workspaceId,created.sha);
    } catch(error) {
      if(error instanceof GitHubPublishingError){
        if(error.code==="github_publish_conflict")this.database.prepare(`UPDATE workspace_publish_operations SET status='conflict',error_code=?,updated_at=? WHERE id=?`).run(error.code,new Date().toISOString(),operation.id);
        else if(operation.status==="creating_commit")this.database.prepare(`UPDATE workspace_publish_operations SET status='recovery_required',error_code=?,updated_at=? WHERE id=?`).run(error.code,new Date().toISOString(),operation.id);
        else if(operation.status==="prepared")this.database.prepare(`UPDATE workspace_publish_operations SET status='failed',error_code=?,updated_at=? WHERE id=?`).run(error.code,new Date().toISOString(),operation.id);
        throw error;
      }
      throw new GitHubPublishingError("github_unavailable",503);
    }
  }

  private async updateRef(target:{owner:string;name:string},branch:string,token:string,operation:PublishOperation):Promise<void>{
    const route=`/git/refs/heads/${encodeURIComponent(branch)}`;
    const current=await this.request(target,token,route,"GET");
    if(current.status!==200||!record(current.body)||!record(current.body.object)||typeof current.body.object.sha!=="string"){
      throw this.classify(current.status);
    }
    if(current.body.object.sha===operation.commit_sha)return;
    if(current.body.object.sha!==operation.expected_head_sha)return this.markConflict(operation);
    const updated=await this.request(target,token,route,"PATCH",{sha:operation.commit_sha,force:false});
    if(updated.status===409||updated.status===422)return this.markConflict(operation);
    if(updated.status!==200||!record(updated.body)||!record(updated.body.object)||updated.body.object.sha!==operation.commit_sha){
      throw this.classify(updated.status);
    }
  }

  async createOrGetPullRequest(userId:string,repositoryId:string,config:GitHubAppConfig){
    const branch=await this.branches.get(userId,repositoryId,config);
    if(!branch||branch.status!=="active"||!branch.headCommitSha)throw new GitHubPublishingError("repository_branch_unavailable",409);
    if(branch.headCommitSha===branch.baseCommitSha)throw new GitHubPublishingError("no_published_changes",409);
    const lastPublish=this.database.prepare(`SELECT commit_sha AS commitSha FROM workspace_publish_operations
      WHERE user_id=? AND repository_id=? AND branch_ref=? AND status='complete' ORDER BY updated_at DESC LIMIT 1`)
      .get(userId,repositoryId,branch.featureBranch) as {commitSha:string|null}|undefined;
    if(!lastPublish?.commitSha)throw new GitHubPublishingError("no_published_changes",409);
    if(lastPublish.commitSha!==branch.headCommitSha)throw new GitHubPublishingError("github_publish_conflict",409);
    const row=this.database.prepare("SELECT pull_request_number AS number,pull_request_url AS url,pull_request_state AS state FROM repository_branches WHERE user_id=? AND repository_id=?")
      .get(userId,repositoryId) as {number:number|null;url:string|null;state:string|null}|undefined;
    const installation=this.database.prepare("SELECT installation_id AS id FROM repository_branches WHERE user_id=? AND repository_id=?")
      .get(userId,repositoryId) as {id:string}|undefined;
    if(!installation)throw new GitHubPublishingError("repository_branch_unavailable",409);
    let token:string;
    try{token=await createGitHubInstallationToken(installation.id,config,this.fetchImpl,{contents:"read",pull_requests:"write"});}
    catch{throw new GitHubPublishingError("github_pull_request_permission_required",403);}
    const target={owner:branch.owner,name:branch.repositoryName};
    const pullRequestRequest=async(route:string,method="GET",body?:unknown)=>{
      const result=await this.request(target,token,route,method,body);
      if(result.status===403)throw new GitHubPublishingError("github_pull_request_permission_required",403);
      return result;
    };
    if(row?.number){
      const existing=await pullRequestRequest(`/pulls/${row.number}`);
      if(existing.status!==200)throw this.classify(existing.status);
      if(record(existing.body)&&typeof existing.body.html_url==="string"&&record(existing.body.head)&&record(existing.body.base)){
        const validHead=existing.body.head.ref===branch.featureBranch;
        const validBase=existing.body.base.ref===branch.defaultBranch;
        if(validHead&&validBase&&existing.body.state==="open")return {number:row.number,url:existing.body.html_url,state:"open"};
        throw new GitHubPublishingError("pull_request_closed",409);
      }
    }
    const query=new URLSearchParams({state:"all",head:`${branch.owner}:${branch.featureBranch}`,base:branch.defaultBranch});
    const matches=await pullRequestRequest(`/pulls?${query}`);
    if(matches.status!==200||!Array.isArray(matches.body))throw this.classify(matches.status);
    const found=matches.body.find((candidate:unknown)=>record(candidate)&&record(candidate.head)&&record(candidate.base)&&
      candidate.head.ref===branch.featureBranch&&candidate.base.ref===branch.defaultBranch);
    if(found&&record(found)&&found.state!=="open")throw new GitHubPublishingError("pull_request_closed",409);
    let pr=found;
    if(!pr){
      const created=await pullRequestRequest("/pulls","POST",{
        title:`PocketCode changes for ${branch.repositoryName}`,
        head:branch.featureBranch,base:branch.defaultBranch,
        body:"## Summary\nChanges published from a reviewed PocketCode workspace.\n\nReview the diff and checks before merging.",
        draft:false,
      });
      if(created.status!==201||!record(created.body))throw this.classify(created.status);
      pr=created.body;
    }
    if(!record(pr)||typeof pr.number!=="number"||typeof pr.html_url!=="string")throw new GitHubPublishingError("github_invalid_response",502);
    this.database.prepare(`UPDATE repository_branches SET pull_request_number=?,pull_request_url=?,pull_request_state='open',pull_request_updated_at=?,updated_at=?
      WHERE user_id=? AND repository_id=?`).run(pr.number,pr.html_url,new Date().toISOString(),new Date().toISOString(),userId,repositoryId);
    return {number:pr.number,url:pr.html_url,state:"open"};
  }
}
