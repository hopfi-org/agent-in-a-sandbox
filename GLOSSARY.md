# Autopilot

Autopilot turns approved tickets into reviewed pull requests without supervision. A human sets the course by writing the spec and tickets; Autopilot does the work and hands back the result.

## Language

### System

**Autopilot**:
The whole system: everything that takes a ticket from approved to pull request.
_Avoid_: Harness, framework, bot

**Supervisor**:
The deterministic part of Autopilot that chooses tickets, starts agents and decides whether their work passed. It never calls a model itself.
_Avoid_: Orchestrator, scheduler, harness

**Agent**:
A model-driven worker that carries out one attempt, review or fix round inside a sandbox.
_Avoid_: Bot, worker, subagent

**Runner**:
The interchangeable means by which the supervisor drives a particular agent program.
_Avoid_: Adapter, driver, provider

**Target repo**:
A repository that Autopilot works on. Autopilot's own repository is the first one.
_Avoid_: Project, workspace

**Dogfooding**:
Autopilot working on its own repository under the same rules as any other target repo.
_Avoid_: Self-hosting, bootstrapping

### Work

**Ticket**:
A unit of work small enough for one agent to finish in one attempt, with its blocking tickets declared.
_Avoid_: Task, job, story

**Spec**:
The agreed description of a feature, from which its tickets are cut.
_Avoid_: PRD, requirements document

**Test seam**:
A public boundary at which a ticket's behaviour is tested, agreed with a human before work starts.
_Avoid_: Test point, interface

**Invariant**:
A statement about a feature that must hold in every state, precise enough that a concrete situation could break it.
_Avoid_: Rule, property, constraint

**Frontier**:
The tickets that are ready for an agent and whose blocking tickets are all done.
_Avoid_: Queue, backlog

**Attempt**:
One try by one agent at one ticket, from a clean start to a verdict or a stop.
_Avoid_: Run, session, iteration

**Sandbox**:
The isolated machine in which exactly one attempt, verdict, review or fix round takes place. A verdict uses a second one if its gate has to run again.
_Avoid_: Container, VM, environment

**Quota**:
How much work the user's plan for an agent program allows. It consists of any number of quota windows, or none.
_Avoid_: Budget, rate limit, credits

**Quota window**:
A part of the quota that covers one period, with its own use and its own reset.
_Avoid_: Limit, bucket

**Quota limit**:
The share of any quota window from which Autopilot starts no new attempt, so that the user keeps the rest.
_Avoid_: Threshold, reserve

**Trouble**:
A passing problem with the network, GitHub or the machine that ends an attempt or a request without a result. It never counts as a failed attempt. A wrong setup isn't trouble, because waiting doesn't help.
_Avoid_: Error, failure, outage

### Trust

**Gate**:
The set of checks a target repo requires before an attempt's work is acceptable.
_Avoid_: Pipeline, CI, verify step

**Verdict**:
The supervisor's own pass or fail result from running the gate on an attempt's work. An agent's gate results are never a verdict.
_Avoid_: Result, status

**Review**:
An agent's reading of work that already has a passing verdict, for one purpose: standards, match with the spec, or weakened checks. It reports findings and never changes the verdict. A review after a fix round covers only the earlier findings and what that round changed.
_Avoid_: Verdict, approval, check

**Finding**:
One problem that a review reports, at a specific place in the work. It is either a must-fix finding or a note.
_Avoid_: Issue, comment, error

**Must-fix finding**:
A finding that names a breached standard, an unmet requirement or a weakened check.
_Avoid_: Blocker, critical issue

**Note**:
A finding that isn't worth holding up the work. Once the pull request is merged, its notes are collected in the ticket "Review notes" for a human to go through later.
_Avoid_: Nitpick, warning, minor issue

**Fix round**:
One of up to three chances to resolve must-fix findings before the pull request opens. It is not an attempt and never counts as a failed one.
_Avoid_: Retry, second attempt

**Protected path**:
A part of a target repo that an attempt may not change unless its ticket explicitly allows it.
_Avoid_: Locked file, read-only path

**Collaborator**:
A person with write access to the target repo, and the only kind of author whose text reaches an agent.
_Avoid_: User, contributor, maintainer

**Merge policy**:
A target repo's setting for who merges passing work: a human, or Autopilot itself.
_Avoid_: Autonomy level, auto-merge flag
