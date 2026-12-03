import { useMutation, useQueryClient } from '@tanstack/react-query'
import { AlertTriangleIcon, CheckCircle2Icon, DownloadIcon, SaveIcon, Trash2Icon } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'react-router'

import { ApiError, createWorkflow, deleteWorkflow, parseWorkflow, postPlan, saveWorkflowGraph } from '@/api/client'
import { queryKeys, useWorkflows } from '@/api/queries'
import type { ParsedWorkflow } from '@onni/api-client'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { AppSelect } from '@/components/ui/app-select'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toaster'
import { useI18n } from '@/lib/i18n'
import { useNavigate } from '@/lib/project-router'
import {
  blankGraph,
  compileSteps,
  graphForWorkflow,
  graphYaml,
  graphYamlFilename,
  skillStackOfGraph,
  stepsFromPlan,
} from '@/lib/workflow-graph'

import { WorkflowPreview } from './workflow-preview'
import { WorkflowsLoading } from './workflows-loading'

/** A new file starts as a runnable one-step workflow; positions are the preview's to work out. */
const blankYaml = () => {
  const { layout: _layout, ...graph } = blankGraph()
  return graphYaml('', '', graph)
}

type Checked = { text: string; workflow?: ParsedWorkflow; error?: string }

/**
 * The workflow editor, at /p/:projectId/workflows[/:name]: the file's YAML, validated by the
 * server as you type (it owns YAML and the rules), beside a read-only drawing of the graph.
 */
export function WorkflowEditorRoute() {
  const { t } = useI18n()
  const { name: routeName } = useParams()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const workflows = useWorkflows()

  const [text, setText] = useState(blankYaml)
  const [dirty, setDirty] = useState(false)
  const [checked, setChecked] = useState<Checked | null>(null)
  /** The last answer that parsed, so the preview does not blink out while a line is half typed. */
  const [parsed, setParsed] = useState<ParsedWorkflow | null>(null)
  const [planText, setPlanText] = useState('')
  const [confirm, setConfirm] = useState<
    { kind: 'overwrite' } | { kind: 'shadow' } | { kind: 'discard'; to: string } | { kind: 'delete'; name: string } | null
  >(null)
  const loadedFor = useRef<string | null>(null)

  // Load once per route name — a background refetch must never clobber edits in progress.
  useEffect(() => {
    const key = routeName ?? '(new)'
    if (loadedFor.current === key) return
    if (routeName && !workflows.data) return
    loadedFor.current = key
    const def = routeName ? workflows.data?.workflows.find((w) => w.name === routeName) : undefined
    // A built-in is a template: it saves as your own copy unless you rename it back.
    setText(
      def
        ? graphYaml(def.source === 'built-in' ? `${def.name}-copy` : def.name, def.description ?? '', def.graph ?? compileSteps(def.steps))
        : blankYaml(),
    )
    setDirty(false)
    setChecked(null)
    setParsed(null)
    if (routeName && !def) toast(t('No workflow named “{name}” — starting a new one.', { name: routeName }), { tone: 'danger' })
  }, [routeName, workflows.data])

  useEffect(() => {
    let stale = false
    const timer = setTimeout(() => {
      parseWorkflow(text)
        .then((workflow) => {
          if (stale) return
          setChecked({ text, workflow })
          setParsed(workflow)
        })
        .catch((err: unknown) => {
          if (!stale) setChecked({ text, error: err instanceof Error ? err.message : String(err) })
        })
    }, 350)
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [text])

  const graph = useMemo(() => (parsed ? graphForWorkflow(parsed) : null), [parsed])
  /** The answer for exactly what is in the box; anything older must not gate or feed a Save. */
  const current = checked?.text === text ? checked : null
  const name = current?.workflow?.name.trim() ?? ''

  const save = useMutation({
    mutationFn: ({ workflow, overwrite }: { workflow: ParsedWorkflow; overwrite: boolean }) => {
      const head = {
        name: workflow.name.trim(),
        ...(workflow.description?.trim() ? { description: workflow.description.trim() } : {}),
      }
      const next = workflow.graph ?? graphForWorkflow(workflow)
      // A pure stack of skills stays in the portable compact form (spec 012); anything richer is
      // a `version: 2` graph.
      const stack = skillStackOfGraph(next)
      return stack
        ? createWorkflow({ ...head, skills: stack, ...(overwrite ? { overwrite: true } : {}) })
        : saveWorkflowGraph({ ...head, graph: next, overwrite })
    },
    onSuccess: (res) => {
      setDirty(false)
      toast(t('Saved {file}', { file: res.path.split('/').pop() ?? res.path }))
      void queryClient.invalidateQueries({ queryKey: queryKeys.workflows })
      if (res.name !== routeName) {
        loadedFor.current = res.name
        void navigate(`/workflows/${encodeURIComponent(res.name)}`)
      }
    },
    onError: (err, { overwrite }) => {
      if (!overwrite && err instanceof ApiError && err.exists) {
        setConfirm({ kind: 'overwrite' })
        return
      }
      toast(err instanceof Error ? err.message : String(err), { tone: 'danger' })
    },
  })
  const saveAs = (overwrite: boolean) => {
    if (current?.workflow) save.mutate({ workflow: current.workflow, overwrite })
  }

  // The planner turns a plain-language brief into a proposed chain, opened here to review and
  // Save (#414). It never hard-fails: a degraded answer is a one-step plan.
  const autoPlan = useMutation({
    mutationFn: () => postPlan(planText.trim()),
    onSuccess: (plan) => {
      setText(graphYaml(plan.name?.trim() ?? '', '', compileSteps(stepsFromPlan(plan.steps))))
      setDirty(true)
      setPlanText('')
      toast(
        plan.fallback ? t('Planner unavailable — added a single step. Edit, then Save.') : t('Built a workflow — review, tweak, then Save.'),
        plan.fallback ? { tone: 'danger' } : undefined,
      )
    },
    onError: (err) => toast(err instanceof Error ? err.message : String(err), { tone: 'danger' }),
  })

  const del = useMutation({
    mutationFn: (workflowName: string) => deleteWorkflow(workflowName),
    onSuccess: (_, workflowName) => {
      toast(t('Deleted “{name}”.', { name: workflowName }))
      setDirty(false)
      void queryClient.invalidateQueries({ queryKey: queryKeys.workflows })
      void navigate('/workflows')
    },
    onError: (err) => toast(err instanceof Error ? err.message : String(err), { tone: 'danger' }),
  })

  // Export is the text as it stands, unsaved edits included.
  const exportYaml = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/yaml;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = graphYamlFilename(name || routeName || '')
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  if (routeName && workflows.isPending) return <WorkflowsLoading />

  const opened = routeName ? workflows.data?.workflows.find((w) => w.name === routeName) : undefined
  // Re-saving the file this editor was opened from overwrites silently.
  const savingOwnFile = opened?.source === 'file' && name === routeName
  // A file named like a built-in (`quick-task`) REPLACES it for every task in the repo.
  const shadowsBuiltIn = Boolean(workflows.data?.workflows.some((w) => w.name === name && w.source === 'built-in'))
  const canSave = Boolean(current?.workflow) && !save.isPending

  return (
    <div data-route="workflows" className="flex h-full min-h-0 flex-col">
      <header className="flex h-12 shrink-0 items-center gap-2 overflow-x-auto border-b border-border bg-background px-3 [&>*]:shrink-0">
        <AppSelect
          aria-label={t('Open workflow')}
          className="h-8 max-w-44 rounded-md border border-transparent bg-transparent px-1.5 text-[13px] font-medium outline-none hover:border-border focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
          value={routeName ?? ''}
          onChange={(e) => {
            const to = e.target.value ? `/workflows/${encodeURIComponent(e.target.value)}` : '/workflows'
            if (dirty) setConfirm({ kind: 'discard', to })
            else void navigate(to)
          }}
        >
          <option value="">{t('New workflow')}</option>
          <optgroup label={t('This repo')}>
            {workflows.data?.workflows
              .filter((w) => w.source === 'file')
              .map((w) => (
                <option key={w.name} value={w.name}>
                  {w.name}
                  {w.graph ? '' : ' (v1)'}
                </option>
              ))}
          </optgroup>
          <optgroup label={t('Built-in templates')}>
            {workflows.data?.workflows
              .filter((w) => w.source === 'built-in')
              .map((w) => (
                <option key={w.name} value={w.name}>
                  {w.name}
                </option>
              ))}
          </optgroup>
        </AppSelect>
        {dirty && <span className="size-1.5 rounded-full bg-primary" title={t('Unsaved changes')} aria-label={t('Unsaved changes')} />}
        <span role="status" className="flex items-center gap-1 text-[12px] text-muted-foreground">
          {!current ? (
            t('checking…')
          ) : current.error !== undefined ? (
            <>
              <AlertTriangleIcon className="size-3.5 text-danger" /> {t('invalid')}
            </>
          ) : (
            <>
              <CheckCircle2Icon className="size-3.5" /> {t('valid')}
            </>
          )}
        </span>
        <div className="ml-auto flex items-center gap-1">
          {opened?.source === 'file' && (
            <Button size="sm" variant="danger-ghost" disabled={del.isPending} onClick={() => setConfirm({ kind: 'delete', name: opened.name })}>
              <Trash2Icon /> {t('Delete workflow')}
            </Button>
          )}
          <Button size="sm" variant="ghost" title={t('Export as a .yaml file')} aria-label={t('Export YAML')} onClick={exportYaml}>
            <DownloadIcon />
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={!canSave}
            onClick={() => (shadowsBuiltIn && !savingOwnFile ? setConfirm({ kind: 'shadow' }) : saveAs(savingOwnFile))}
          >
            <SaveIcon /> {t('Save')}
          </Button>
        </div>
      </header>

      <div className="grid min-h-0 flex-1 grid-rows-2 md:grid-cols-2 md:grid-rows-1">
        <div className="flex min-h-0 flex-col gap-2 border-b border-border p-3 md:border-r md:border-b-0">
          <Textarea
            aria-label={t('Workflow YAML')}
            spellCheck={false}
            value={text}
            onChange={(e) => {
              setText(e.target.value)
              setDirty(true)
            }}
            className="min-h-0 flex-1 resize-none font-mono text-[12px] leading-relaxed [field-sizing:fixed]"
          />
          {current?.error !== undefined && (
            <p role="alert" className="max-h-32 shrink-0 overflow-auto text-[12px] whitespace-pre-wrap text-danger">
              {current.error}
            </p>
          )}
          <div className="flex shrink-0 gap-2">
            <Input
              aria-label={t('build from a description — replaces the YAML')}
              placeholder={t('implement, run the tests, then review…')}
              value={planText}
              onChange={(e) => setPlanText(e.target.value)}
              className="h-8 text-[12px]"
            />
            <Button size="sm" variant="outline" disabled={!planText.trim() || autoPlan.isPending} onClick={() => autoPlan.mutate()}>
              {autoPlan.isPending ? t('Building…') : t('Build workflow')}
            </Button>
          </div>
        </div>
        <div className="relative min-h-0">{graph ? <WorkflowPreview graph={graph} /> : null}</div>
      </div>

      <AlertDialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialogContent data-slot="wg-confirm-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm?.kind === 'overwrite'
                ? t('“{name}” already exists', { name })
                : confirm?.kind === 'shadow'
                  ? t('Replace the built-in “{name}”?', { name })
                  : confirm?.kind === 'delete'
                    ? t('Delete “{name}”?', { name: confirm.name })
                    : t('Discard unsaved changes?')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm?.kind === 'overwrite'
                ? t('Saving replaces the existing workflow file — including a v1 file of the same name. There is no undo.')
                : confirm?.kind === 'shadow'
                  ? t(
                      'A saved file with a built-in name takes its place for every task in this repository, including tasks that use the default. Rename it to keep the built-in; delete the file to bring it back.',
                    )
                  : confirm?.kind === 'delete'
                    ? t('This removes the workflow file from the repository. Tasks already started with it keep running; there is no undo.')
                    : t('The edits to this workflow have not been saved.')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('Keep editing')}</AlertDialogCancel>
            <AlertDialogAction
              data-slot="wg-confirm-action"
              onClick={() => {
                if (confirm?.kind === 'overwrite') saveAs(true)
                else if (confirm?.kind === 'shadow') saveAs(false)
                else if (confirm?.kind === 'delete') del.mutate(confirm.name)
                else if (confirm?.kind === 'discard') {
                  setDirty(false)
                  void navigate(confirm.to)
                }
                setConfirm(null)
              }}
            >
              {confirm?.kind === 'overwrite'
                ? t('Overwrite')
                : confirm?.kind === 'shadow'
                  ? t('Replace built-in')
                  : confirm?.kind === 'delete'
                    ? t('Delete')
                    : t('Discard')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
