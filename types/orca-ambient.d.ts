// Orca Host API 1.10 declaration snapshot for builds without the local SDK.
declare module 'orca' {
  export type OrcaElement = { readonly $$typeof: symbol }
  export type OrcaNode =
    | OrcaElement
    | string
    | number
    | boolean
    | null
    | undefined
    | readonly OrcaNode[]

  export type OrcaComponent<P> = (props: P) => OrcaNode

  export type ReadonlyAtom<T> = { readonly __orcaAtom: T }

  export type Atom<T> = ReadonlyAtom<T> & { readonly __orcaWritable: true }
  export type Disposable = { dispose(): void }
  export type Theme = { colorScheme: 'light' | 'dark' }
  export type JsonValue =
    | string
    | number
    | boolean
    | null
    | JsonValue[]
    | { [key: string]: JsonValue }

  export const Fragment: unique symbol
  export function h(type: unknown, props: object | null, ...children: OrcaNode[]): OrcaElement

  export type PersistScope = 'memory' | 'plugin' | 'workspace' | 'storage'
  export type AtomOptions<T> = {
    persist?: PersistScope
    version?: number
    migrate?: (stored: JsonValue, fromVersion: number) => T
  }

  export function atom<T>(initial: T): Atom<T>

  export function atom<T>(key: string, initial: T, options?: AtomOptions<T>): Atom<T>

  export function derived<T>(compute: () => T): ReadonlyAtom<T>
  export function read<T>(atom: ReadonlyAtom<T>): T

  export function set<T>(atom: Atom<T>, value: T): void

  export function update<T>(atom: Atom<T>, updater: (previous: T) => T): void

  export function mount(component: () => OrcaNode): void

  export type PanelContext = {
    subscriptions: Disposable[]
    signal: AbortSignal
    visible: ReadonlyAtom<boolean>
    panel: { id: string }
  }

  export type PanelSetup = (ctx: PanelContext) => void | (() => void)

  export type HostCallOptions = { signal?: AbortSignal; timeoutMs?: number }

  export type HostError = Error & { code: string; retryable: boolean; retryAfterMs?: number }

  export type HostMethods = {
    "workspace.readContext": { params: Record<string, never> | undefined; result: { workspaceId?: string; branch: string; displayName: string; terminals: { id: string; title?: string }[] } | null }
    "notifications.show": { params: { title: string; body?: string }; result: { delivered: boolean } }
    "storage.get": { params: { key: string }; result: { value: JsonValue } }
    "storage.set": { params: { key: string; value: JsonValue }; result: { ok: true } }
    "storage.delete": { params: { key: string }; result: { ok: true } }
    "storage.keys": { params: Record<string, never> | undefined; result: { keys: string[] } }
    "secrets.get": { params: { key: string }; result: { value: string | null } }
    "secrets.set": { params: { key: string; value: string }; result: { ok: true } }
    "secrets.delete": { params: { key: string }; result: { ok: true } }
    "secrets.protection": { params: Record<string, never> | undefined; result: { status: "os-keyring" | "unavailable" } }
    "settings.get": { params: Record<string, never> | undefined; result: { settings: Record<string, JsonValue> } }
    "settings.set": { params: { key: string; value: JsonValue }; result: { ok: true } }
    "shell.openExternal": { params: { url: string }; result: { opened: boolean; reason?: "cancelled" | "consent-unavailable" } }
    "files.saveAs": { params: { suggestedName?: string; mimeType?: string; data: string | ArrayBuffer }; result: { status: "saved" | "cancelled" } }
    "plugin.request": { params: { name: string; input?: JsonValue; timeoutMs?: number }; result: { output: JsonValue } }
    "agents.list": { params: { workspaceId?: string } | undefined; result: { agents: { terminalId: string | null; title: string | null; agent: string | null; state: "working" | "blocked" | "waiting" | "done"; stateStartedAt: number; sessionId?: string | null; task?: { title: string } | null }[] } }
    "events.subscribe": { params: { event: "workspace.created" | "workspace.removed" | "agent.status.changed" | "workspace.changed" | "editor.typography.changed" }; result: { ok: true } }
    "editor.readTypography": { params: Record<string, never> | undefined; result: { fontFamily: string; cssFontFamily: string; fontSize: number; fontWeight: string; lineHeight: number; fontLigatures: boolean; wordWrap: "on" | "off"; minimap: boolean } }
  }

  export type PluginEvents = {
    "workspace.created": { workspaceId: string; workspaceListId?: string; kind: "worktree" | "folder"; path: string; branch: string }
    "workspace.removed": { workspaceId: string; workspaceListId?: string; kind: "worktree" | "folder"; path: string }
    "agent.status.changed": { workspaceId: string | null; workspaceListId?: string; paneKey: string; terminalId?: string; title?: string; state: "working" | "blocked" | "waiting" | "done"; receivedAt: number; mainAgent?: { state: "working" | "blocked" | "waiting" | "done"; outcome?: "success" | "failure" | "cancellation" | "superseded" | "interruption" | "unconfirmed"; stateStartedAt: number }; sessionId?: string }
    "workspace.changed": { context: { workspaceId?: string; branch: string; displayName: string; terminals: { id: string; title?: string }[] } | null }
    "editor.typography.changed": { fontFamily: string; cssFontFamily: string; fontSize: number; fontWeight: string; lineHeight: number; fontLigatures: boolean; wordWrap: "on" | "off"; minimap: boolean }
  }

  export type HostMethod = keyof HostMethods
  export const host: {
    call<K extends HostMethod>(
      method: K,
      ...args: Record<string, never> extends HostMethods[K]['params']
        ? [params?: HostMethods[K]['params'], options?: HostCallOptions]
        : [params: HostMethods[K]['params'], options?: HostCallOptions]
    ): Promise<HostMethods[K]['result']>
    has(method: string): boolean
  }

  export const api: { readonly major: number; readonly minor: number }
  export const env: {
    readonly locale: string
    readonly theme: Theme
    readonly client: 'desktop'
  }
  export const ui: {
    readonly catalog: number
    has(component: string, prop?: string): boolean
  }
}

declare module 'orca/jsx-runtime' {
  import type { OrcaElement, OrcaNode } from 'orca'
  export { Fragment } from 'orca'
  export function jsx(type: unknown, props: object, key?: string | number): OrcaElement
  export function jsxs(type: unknown, props: object, key?: string | number): OrcaElement
  export namespace JSX {
    type Element = OrcaElement
    type ElementType = (props: never) => OrcaNode
    type ElementChildrenAttribute = { children: unknown }
    type IntrinsicAttributes = { key?: string | number }
    type IntrinsicElements = {}
  }
}

declare module 'orca/jsx-dev-runtime' {
  import type { OrcaElement } from 'orca'
  export { Fragment, JSX } from 'orca/jsx-runtime'
  export function jsxDEV(type: unknown, props: object, key?: string | number): OrcaElement
}

declare module 'orca' {
  import type { OrcaComponent, OrcaNode } from 'orca'

  export type Gap = 'none' | 'xs' | 'sm' | 'md' | 'lg'
  export type Align = 'start' | 'center' | 'end' | 'stretch'

  export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  export type Size = 'xs' | 'sm' | 'md'
  export type Variant = 'solid' | 'outline' | 'ghost'
  export type Press = () => unknown

  export type IconName =
    | 'activity'
    | 'bar-chart-3'
    | 'bell'
    | 'blocks'
    | 'book'
    | 'bot'
    | 'bug'
    | 'calendar'
    | 'cloud'
    | 'code'
    | 'database'
    | 'file-text'
    | 'flag'
    | 'folder'
    | 'gauge'
    | 'globe'
    | 'hammer'
    | 'layers'
    | 'lightbulb'
    | 'package'
    | 'plug'
    | 'puzzle'
    | 'rocket'
    | 'star'
    | 'terminal'
    | 'wrench'
    | 'zap'
    | 'add'
    | 'remove'
    | 'delete'
    | 'edit'
    | 'refresh'
    | 'search'
    | 'settings'
    | 'check'
    | 'close'
    | 'info'
    | 'warning'
    | 'error'
    | 'open-external'
    | 'copy'
    | 'download'
    | 'upload'
    | 'play'
    | 'pause'
    | 'stop'
    | 'more'
    | 'expand'
    | 'collapse'
    | 'next'
    | 'filter'
    | 'branch'
    | 'file'
    | 'agent'
    | 'link'

  export type WithChildren = { children?: OrcaNode }
  export type Leaf = { children?: never }

  export type MaxHeight = 'sm' | 'md' | 'lg' | 'none'

  export type StackProps = WithChildren & { gap?: Gap; align?: Align }
  export type RowProps = WithChildren & {
    gap?: Gap
    align?: Align
    justify?: 'start' | 'center' | 'end' | 'between'
    wrap?: boolean
  }
  export type TextProps = WithChildren & {
    tone?: Tone
    muted?: boolean
    size?: Size
    weight?: 'regular' | 'medium' | 'semibold'
    truncate?: boolean
  }
  export type HeadingProps = WithChildren & { level?: 1 | 2 | 3 }
  export type ButtonProps = WithChildren & {
    variant?: Variant
    tone?: Tone
    size?: Size
    icon?: IconName
    tooltip?: string
    disabled?: boolean
    onPress?: Press
  }
  export type IconButtonProps = Leaf & {
    icon: IconName
    label: string
    tooltip?: string
    variant?: Variant
    tone?: Tone
    size?: Size
    disabled?: boolean
    onPress?: Press
  }
  export type BadgeProps = WithChildren & { tone?: Tone }
  export type CardProps = WithChildren & { title?: string; description?: string }
  export type ListProps = WithChildren & { label?: string }

  export type ListItemProps = WithChildren & {
    title?: string
    description?: string
    icon?: IconName
    current?: boolean
    disabled?: boolean
    onPress?: Press
  }

  export type InputProps = Leaf & {
    label: string
    labelHidden?: boolean
    value?: string
    defaultValue?: string
    placeholder?: string
    type?: 'text' | 'search' | 'password'
    maxLength?: number
    invalid?: boolean
    disabled?: boolean
    onChange?: (value: string) => void
    onSubmit?: (value: string) => void
  }
  export type SwitchProps = Leaf & {
    label: string
    checked?: boolean
    defaultChecked?: boolean
    disabled?: boolean
    onChange?: (checked: boolean) => void
  }
  export type SelectProps = Leaf & {
    label: string
    labelHidden?: boolean
    value?: string
    defaultValue?: string
    placeholder?: string
    options: readonly { value: string; label: string; disabled?: boolean }[]
    disabled?: boolean
    onChange?: (value: string) => void
  }
  export type SeparatorProps = Leaf & { orientation?: 'horizontal' | 'vertical' }
  export type ProgressProps = Leaf & { label: string; labelHidden?: boolean; value?: number }
  export type SpinnerProps = Leaf & { label: string; labelHidden?: boolean }
  export type EmptyStateProps = WithChildren & {
    title: string
    description?: string
    icon?: IconName
  }
  export type LinkProps = WithChildren & { href?: string; onPress?: Press }
  export type CodeProps = WithChildren & { block?: boolean }

  export type TextareaProps = Leaf & {
    label: string
    labelHidden?: boolean
    value?: string
    defaultValue?: string
    placeholder?: string
    rows?: number
    maxLength?: number
    invalid?: boolean
    disabled?: boolean
    onChange?: (value: string) => void
    onSubmit?: (value: string) => void
  }
  export type CheckboxProps = Leaf & {
    label: string
    description?: string
    checked?: boolean
    defaultChecked?: boolean
    disabled?: boolean
    onChange?: (checked: boolean) => void
  }
  export type RadioOption = {
    value: string
    label: string
    description?: string
    disabled?: boolean
  }
  export type RadioGroupProps = Leaf & {
    label: string
    labelHidden?: boolean
    value?: string
    defaultValue?: string
    options: readonly RadioOption[]
    orientation?: 'vertical' | 'horizontal'
    disabled?: boolean
    onChange?: (value: string) => void
  }
  export type SliderProps = Leaf & {
    label: string
    labelHidden?: boolean
    value?: number
    defaultValue?: number
    min?: number
    max?: number
    step?: number
    showValue?: boolean
    disabled?: boolean
    onChange?: (value: number) => void
  }

  export type FieldProps = WithChildren & {
    label: string
    description?: string
    error?: string
    required?: boolean
  }
  export const Stack: OrcaComponent<StackProps>
  export const Row: OrcaComponent<RowProps>
  export const Text: OrcaComponent<TextProps>
  export const Heading: OrcaComponent<HeadingProps>
  export const Button: OrcaComponent<ButtonProps>
  export const IconButton: OrcaComponent<IconButtonProps>
  export const Badge: OrcaComponent<BadgeProps>
  export const Card: OrcaComponent<CardProps>
  export const List: OrcaComponent<ListProps>
  export const ListItem: OrcaComponent<ListItemProps>
  export const Input: OrcaComponent<InputProps>
  export const Switch: OrcaComponent<SwitchProps>
  export const Select: OrcaComponent<SelectProps>
  export const Separator: OrcaComponent<SeparatorProps>
  export const Progress: OrcaComponent<ProgressProps>
  export const Spinner: OrcaComponent<SpinnerProps>
  export const EmptyState: OrcaComponent<EmptyStateProps>
  export const Link: OrcaComponent<LinkProps>
  export const Code: OrcaComponent<CodeProps>
  export const Textarea: OrcaComponent<TextareaProps>
  export const Checkbox: OrcaComponent<CheckboxProps>
  export const RadioGroup: OrcaComponent<RadioGroupProps>
  export const Slider: OrcaComponent<SliderProps>
  export const Field: OrcaComponent<FieldProps>

  export type ComponentName =
    | 'Stack'
    | 'Row'
    | 'Text'
    | 'Heading'
    | 'Button'
    | 'IconButton'
    | 'Badge'
    | 'Card'
    | 'List'
    | 'ListItem'
    | 'Input'
    | 'Switch'
    | 'Select'
    | 'Separator'
    | 'Progress'
    | 'Spinner'
    | 'EmptyState'
    | 'Link'
    | 'Code'
    | 'Textarea'
    | 'Checkbox'
    | 'RadioGroup'
    | 'Slider'
    | 'Field'
    | 'Tabs'
    | 'Tab'
    | 'Collapsible'
    | 'Toolbar'
    | 'Grid'
    | 'Table'
    | 'Tree'
    | 'Markdown'
    | 'CodeView'
    | 'Image'
    | 'KeyValue'
    | 'Callout'
    | 'Skeleton'
    | 'RelativeTime'
    | 'Box'
}

declare module 'orca' {
  import type { Align, Gap, IconName, Leaf, OrcaComponent, Tone, WithChildren } from 'orca'

  export type TabsProps = WithChildren & {
    label: string
    value?: string
    defaultValue?: string
    onChange?: (value: string) => void
  }
  export type TabProps = WithChildren & {
    value: string
    label: string
    icon?: IconName
    disabled?: boolean
  }
  export type CollapsibleProps = WithChildren & {
    title: string
    description?: string
    open?: boolean
    defaultOpen?: boolean
    disabled?: boolean
    onChange?: (open: boolean) => void
  }

  export type ToolbarProps = WithChildren & { label: string; gap?: Gap }
  export type GridProps = WithChildren & {
    columns?: 1 | 2 | 3 | 4 | 5 | 6
    minItemWidth?: 'xs' | 'sm' | 'md' | 'lg'
    gap?: Gap
  }
  export type CalloutProps = WithChildren & { tone?: Tone; title?: string; icon?: IconName }

  export type SkeletonProps = Leaf & {
    shape?: 'text' | 'block' | 'circle'
    lines?: number
    label?: string
  }

  export type BoxLength = number | `${number}%`

  export type BoxProps = WithChildren & {
    direction?: 'row' | 'column'
    gap?: Gap
    padding?: Gap
    paddingX?: Gap
    paddingY?: Gap
    margin?: Gap
    align?: Align
    justify?: 'start' | 'center' | 'end' | 'between'
    wrap?: boolean
    grow?: boolean
    shrink?: boolean
    width?: BoxLength
    height?: BoxLength
    minWidth?: BoxLength
    minHeight?: BoxLength
    maxWidth?: BoxLength
    maxHeight?: BoxLength
    columns?: 1 | 2 | 3 | 4 | 5 | 6
    scroll?: 'x' | 'y' | 'both'
    border?: boolean | Tone
    radius?: 'none' | 'sm' | 'md' | 'lg' | 'full'
    background?: 'none' | 'muted' | 'card' | Tone
  }

  export const Tabs: OrcaComponent<TabsProps>
  export const Tab: OrcaComponent<TabProps>
  export const Collapsible: OrcaComponent<CollapsibleProps>
  export const Toolbar: OrcaComponent<ToolbarProps>
  export const Grid: OrcaComponent<GridProps>
  export const Callout: OrcaComponent<CalloutProps>
  export const Skeleton: OrcaComponent<SkeletonProps>
  export const Box: OrcaComponent<BoxProps>
}

declare module 'orca' {
  import type { IconName, Leaf, MaxHeight, OrcaComponent, Tone } from 'orca'

  export type TableColumn = {
    key: string
    label: string
    align?: 'start' | 'center' | 'end'
    width?: 'auto' | 'xs' | 'sm' | 'md' | 'lg'
    minWidth?: 'auto' | 'xs' | 'sm' | 'md'
    hideBelow?: 'sm' | 'md'
    sortable?: boolean
  }

  export type RelativeTimeFormat = 'long' | 'short' | 'duration'

  export type RelativeTimeCell = { type: 'relative'; at: number; format?: RelativeTimeFormat }
  export type TableCell = string | number | boolean | null | RelativeTimeCell
  export type TableRow = { key: string; cells: Record<string, TableCell>; disabled?: boolean }
  export type TableSort = { column: string; direction: 'asc' | 'desc' }

  export type TableProps = Leaf & {
    label: string
    columns: readonly TableColumn[]
    rows: readonly TableRow[]
    sort?: TableSort
    selectionMode?: 'none' | 'single' | 'multiple'
    selected?: readonly string[]
    defaultSelected?: readonly string[]
    hasMore?: boolean
    loading?: boolean
    emptyText?: string
    maxHeight?: MaxHeight
    onSortChange?: (sort: TableSort) => void
    onSelectionChange?: (selection: { keys: string[] }) => void
    onRowAction?: (row: { key: string }) => void
    onLoadMore?: () => void
  }
  export type TreeItem = {
    key: string
    label: string
    description?: string
    icon?: IconName
    disabled?: boolean
    hasChildren?: boolean
    children?: readonly TreeItem[]
  }

  export type TreeProps = Leaf & {
    label: string
    items: readonly TreeItem[]
    selected?: string
    defaultSelected?: string
    expanded?: readonly string[]
    defaultExpanded?: readonly string[]
    maxHeight?: MaxHeight
    onSelect?: (item: { key: string }) => void
    onToggle?: (item: { key: string; expanded: boolean }) => void
    onAction?: (item: { key: string }) => void
  }

  export type MarkdownProps = Leaf & { content: string }

  export type CodeViewProps = Leaf & {
    code: string
    language?: string
    label?: string
    lineNumbers?: boolean
    wrap?: boolean
    maxHeight?: MaxHeight
  }

  export type ImageProps = Leaf & {
    src: string
    alt: string
    size?: 'xs' | 'sm' | 'md' | 'lg' | 'full'
    fit?: 'contain' | 'cover'
    rounded?: boolean
  }
  export type KeyValueItem = {
    label: string
    value: string | number | boolean | null
    tone?: Tone
    code?: boolean
  }
  export type KeyValueProps = Leaf & { label?: string; items: readonly KeyValueItem[] }

  export type RelativeTimeProps = Leaf & {
    at: number
    format?: RelativeTimeFormat
    tone?: Tone
    muted?: boolean
  }

  export const RelativeTime: OrcaComponent<RelativeTimeProps>
  export const Table: OrcaComponent<TableProps>
  export const Tree: OrcaComponent<TreeProps>
  export const Markdown: OrcaComponent<MarkdownProps>
  export const CodeView: OrcaComponent<CodeViewProps>
  export const Image: OrcaComponent<ImageProps>
  export const KeyValue: OrcaComponent<KeyValueProps>
}

declare module 'orca' {

  export const shell: {
    openExternal(url: string): Promise<HostMethods['shell.openExternal']['result']>
  }

  export const files: {
    saveAs(
      options: HostMethods['files.saveAs']['params']
    ): Promise<HostMethods['files.saveAs']['result']>
  }

  export type OrcaEvents = {
    theme: { colorScheme: 'light' | 'dark' }
  } & PluginEvents
  export function on<E extends keyof OrcaEvents>(
    event: E,
    handler: (payload: OrcaEvents[E]) => void
  ): Disposable

  export interface PluginRequests {}

  export interface PluginPanelEvents {}

  export type PluginRequestInput<K extends keyof PluginRequests> = PluginRequests[K] extends {
    input: infer I
  }
    ? I
    : undefined

  export type PluginRequestOutput<K extends keyof PluginRequests> = PluginRequests[K] extends {
    output: infer O
  }
    ? O
    : null

  export type PluginRequestOptions = { signal?: AbortSignal; timeoutMs?: number }
  export type PluginRequestArgs<K extends keyof PluginRequests> =
    undefined extends PluginRequestInput<K>
      ? [input?: PluginRequestInput<K>, options?: PluginRequestOptions]
      : [input: PluginRequestInput<K>, options?: PluginRequestOptions]

  export type Undeclared<N extends string, Declared> = N extends keyof Declared ? never : N

  export type PluginBridgeApi = {
    request<K extends keyof PluginRequests>(
      name: K,
      ...args: PluginRequestArgs<K>
    ): Promise<PluginRequestOutput<K>>
    request<N extends string>(
      name: Undeclared<N, PluginRequests>,
      input?: JsonValue,
      options?: PluginRequestOptions
    ): Promise<JsonValue>
    on<K extends keyof PluginPanelEvents>(
      event: K,
      handler: (payload: PluginPanelEvents[K]) => void
    ): Disposable
    on<N extends string>(
      event: Undeclared<N, PluginPanelEvents>,
      handler: (payload: JsonValue) => void
    ): Disposable
  }

  export type DataChange = { key: string }

  export type StorageApi = {
    get(key: string): Promise<JsonValue | null>
    set(key: string, value: JsonValue): Promise<void>
    delete(key: string): Promise<void>
    keys(): Promise<string[]>
    onDidChange(listener: (change: DataChange) => void): Disposable
  }

  export type SettingsApi = {
    get(): Promise<Record<string, JsonValue>>
    get(key: string): Promise<JsonValue | undefined>
    set(key: string, value: JsonValue): Promise<void>
    onDidChange(listener: (change: DataChange) => void): Disposable
  }

  export type SecretsApi = {
    get(key: string): Promise<string | null>
    set(key: string, value: string): Promise<void>
    delete(key: string): Promise<void>
  }
  export const plugin: PluginBridgeApi
  export const storage: StorageApi
  export const settings: SettingsApi
  export const secrets: SecretsApi
}

declare module 'orca/host' {

  export type {
    DataChange,
    PluginBridgeApi,
    PluginPanelEvents,
    PluginRequestArgs,
    PluginRequestInput,
    PluginRequestOptions,
    PluginRequestOutput,
    PluginRequests,
    SecretsApi,
    SettingsApi,
    StorageApi,
    Undeclared
  } from 'orca'
  export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
  export type Disposable = { dispose(): void }

  export type HostApiVersion = { readonly major: number; readonly minor: number }

  export type HostErrorCode = "invalid_request" | "invalid_params" | "unknown_method" | "capability_denied" | "consent_required" | "not_permitted" | "rate_limited" | "unavailable" | "action_failed" | "cancelled" | "timeout" | "conflict" | "too_large"

  export type HostCallError = Error & {
    code: HostErrorCode
    retryable: boolean
    retryAfterMs?: number
  }
  export type HostCallOptions = { signal?: AbortSignal }
  export type HostSurface = 'worker' | 'panel' | 'editor'

  export type HostMethods = {
    "workspace.readContext": {
      params: Record<string, never> | undefined
      result: { workspaceId?: string; branch: string; displayName: string; terminals: { id: string; title?: string }[] } | null
      surfaces: "worker" | "panel" | "editor"
    }
    "terminal.sendText": {
      params: { terminalId: string; text: string; enter?: boolean }
      result: { accepted: boolean }
      surfaces: "worker"
    }
    "notifications.show": {
      params: { title: string; body?: string }
      result: { delivered: boolean }
      surfaces: "worker" | "panel" | "editor"
    }
    "storage.get": {
      params: { key: string }
      result: { value: JsonValue }
      surfaces: "worker" | "panel" | "editor"
    }
    "storage.set": {
      params: { key: string; value: JsonValue }
      result: { ok: true }
      surfaces: "worker" | "panel" | "editor"
    }
    "storage.delete": {
      params: { key: string }
      result: { ok: true }
      surfaces: "worker" | "panel" | "editor"
    }
    "storage.keys": {
      params: Record<string, never> | undefined
      result: { keys: string[] }
      surfaces: "worker" | "panel" | "editor"
    }
    "secrets.get": {
      params: { key: string }
      result: { value: string | null }
      surfaces: "worker" | "panel" | "editor"
    }
    "secrets.set": {
      params: { key: string; value: string }
      result: { ok: true }
      surfaces: "worker" | "panel" | "editor"
    }
    "secrets.delete": {
      params: { key: string }
      result: { ok: true }
      surfaces: "worker" | "panel" | "editor"
    }
    "secrets.protection": {
      params: Record<string, never> | undefined
      result: { status: "os-keyring" | "unavailable" }
      surfaces: "worker" | "panel" | "editor"
    }
    "settings.get": {
      params: Record<string, never> | undefined
      result: { settings: Record<string, JsonValue> }
      surfaces: "worker" | "panel" | "editor"
    }
    "settings.set": {
      params: { key: string; value: JsonValue }
      result: { ok: true }
      surfaces: "worker" | "panel" | "editor"
    }
    "shell.openExternal": {
      params: { url: string }
      result: { opened: boolean; reason?: "cancelled" | "consent-unavailable" }
      surfaces: "panel" | "editor"
    }
    "files.saveAs": {
      params: { suggestedName?: string; mimeType?: string; data: string | ArrayBuffer }
      result: { status: "saved" | "cancelled" }
      surfaces: "panel" | "editor"
    }
    "plugin.request": {
      params: { name: string; input?: JsonValue; timeoutMs?: number }
      result: { output: JsonValue }
      surfaces: "panel" | "editor"
    }
    "agents.list": {
      params: { workspaceId?: string } | undefined
      result: { agents: { terminalId: string | null; title: string | null; agent: string | null; state: "working" | "blocked" | "waiting" | "done"; stateStartedAt: number; sessionId?: string | null; task?: { title: string } | null }[] }
      surfaces: "worker" | "panel" | "editor"
    }
    "events.subscribe": {
      params: { event: "workspace.created" | "workspace.removed" | "agent.status.changed" | "workspace.changed" | "editor.typography.changed" }
      result: { ok: true }
      surfaces: "panel" | "editor"
    }
    "statusBar.update": {
      params: { id: string; text?: string; icon?: "activity" | "bar-chart-3" | "bell" | "blocks" | "book" | "bot" | "bug" | "calendar" | "cloud" | "code" | "database" | "file-text" | "flag" | "folder" | "gauge" | "globe" | "hammer" | "layers" | "lightbulb" | "package" | "plug" | "puzzle" | "rocket" | "star" | "terminal" | "wrench" | "zap" | "add" | "remove" | "delete" | "edit" | "refresh" | "search" | "settings" | "check" | "close" | "info" | "warning" | "error" | "open-external" | "copy" | "download" | "upload" | "play" | "pause" | "stop" | "more" | "expand" | "collapse" | "next" | "filter" | "branch" | "file" | "agent" | "link"; tone?: "neutral" | "accent" | "success" | "warning" | "danger"; tooltip?: string; visible?: boolean }
      result: { ok: true }
      surfaces: "worker"
    }
    "appearance.read": {
      params: Record<string, never> | undefined
      result: { revision: string }
      surfaces: "worker"
    }
    "appearance.apply": {
      params: { expectedRevision: string; app: string; terminal: string }
      result: { revision: string; themeId: string; mode: "dark" | "light"; delivery: "published" }
      surfaces: "worker"
    }
    "workspace.list": {
      params: { includeStatus?: boolean } | undefined
      result: { workspaces: { id: string; kind: "worktree" | "folder"; name: string; project?: string | null; projectId?: string | null; path: string; branch: string | null; hostId: string | null; status?: { state: "working" | "permission" | "done" | "active" | "inactive"; unread: boolean; terminalCount: number; lastActivityAt: number | null } }[]; truncated: boolean; statusTruncated?: boolean }
      surfaces: "worker"
    }
    "project.list": {
      params: Record<string, never> | undefined
      result: { projects: { id: string; name: string; kind: "git" | "folder"; hostId: string | null; path: string; hidden?: boolean }[]; truncated: boolean }
      surfaces: "worker"
    }
    "workspace.open": {
      params: { workspaceId: string }
      result: { opened: true }
      surfaces: "worker"
    }
    "workspace.rename": {
      params: { workspaceId: string; name: string }
      result: { name: string }
      surfaces: "worker"
    }
    "terminal.create": {
      params: { workspaceId: string; title?: string; command?: string }
      result: { terminalId: string }
      surfaces: "worker"
    }
    "terminal.read": {
      params: { terminalId: string; maxLines?: number }
      result: { lines: string[]; truncated: boolean }
      surfaces: "worker"
    }
    "agent.launch": {
      params: { workspaceId: string; agent: string; prompt?: string }
      result: { terminalId: string }
      surfaces: "worker"
    }
    "editor.open": {
      params: { workspaceId: string; path: string }
      result: { opened: true }
      surfaces: "worker"
    }
    "commands.run": {
      params: { action: "worktree.history.back" | "worktree.history.forward" | "sidebar.left.toggle" | "sidebar.sleepingWorkspaces.toggle" | "floatingWorkspace.maximize" | "tab.rename" | "workspace.rename" | "workspace.openBoard" | "view.tasks" | "sidebar.right.toggle" | "sidebar.explorer.toggle" | "sidebar.search.toggle" | "sidebar.sourceControl.toggle" | "sidebar.checks.toggle" | "sidebar.ports.toggle" }
      result: { ran: true }
      surfaces: "worker"
    }
    "project.setHidden": {
      params: { projectId: string; hostId?: string; hidden: boolean }
      result: { hostId: string; hidden: boolean }
      surfaces: "worker"
    }
    "terminal.list": {
      params: { workspaceId: string }
      result: { terminals: { id: string; title?: string }[]; truncated: boolean }
      surfaces: "worker"
    }
    "terminal.focus": {
      params: { terminalId: string }
      result: { focused: boolean }
      surfaces: "worker"
    }
    "terminal.close": {
      params: { terminalId: string }
      result: { closed: true }
      surfaces: "worker"
    }
    "workspace.create": {
      params: { projectId: string; hostId?: string; name?: string; baseBranch?: string; agent?: string; prompt?: string; setup?: "skip"; open?: boolean }
      result: { workspaceId: string; terminalId?: string }
      surfaces: "worker"
    }
    "agent.resume": {
      params: { workspaceId: string; agent: "claude" | "codebuddy" | "codex" | "qoder" | "qoder-cn" | "qwen-code" | "gemini" | "antigravity" | "opencode" | "opencode2" | "pi" | "mimo-code" | "droid" | "grok" | "devin" | "omp" | "prime-agent" | "copilot" | "cursor" | "kimi" | "muse" | "zcode" | "dsh" | "jcode" | "kiro" | "hermes"; sessionId: string }
      result: { terminalId: string; started: boolean }
      surfaces: "worker"
    }
    "automation.list": {
      params: Record<string, never> | undefined
      result: { automations: { id: string; name: string; agent: string; prompt: string; promptTruncated: boolean; projectId: string | null; hostId: string | null; workspaceId: string | null; workspaceMode: "existing" | "new-per-run"; schedule: string | null; timezone: string; enabled: boolean; nextRunAt: number | null; lastRunAt: number | null; createdByThisPlugin: boolean }[]; truncated: boolean }
      surfaces: "worker"
    }
    "automation.create": {
      params: { name: string; prompt: string; agent: string; projectId?: string; hostId?: string; workspaceId?: string; schedule: string; timezone?: string; enabled?: boolean; creationKey?: string }
      result: { automationId: string }
      surfaces: "worker"
    }
    "automation.update": {
      params: { automationId: string; name?: string; prompt?: string; schedule?: string; timezone?: string; enabled?: boolean }
      result: { updated: boolean; reason?: "cancelled" | "consent-unavailable" | "changed" }
      surfaces: "worker"
    }
    "automation.delete": {
      params: { automationId: string }
      result: { deleted: boolean; reason?: "cancelled" | "consent-unavailable" | "changed" }
      surfaces: "worker"
    }
    "agent.listSessions": {
      params: { workspaceId?: string; limit?: number } | undefined
      result: { sessions: { sessionId: string; agent: string; title: string; workspaceId: string | null; hostId: string; branch: string | null; createdAt: number | null; updatedAt: number; messageCount: number; totalTokens: number; running: boolean }[]; truncated: boolean }
      surfaces: "worker"
    }
    "editor.readTypography": {
      params: Record<string, never> | undefined
      result: { fontFamily: string; cssFontFamily: string; fontSize: number; fontWeight: string; lineHeight: number; fontLigatures: boolean; wordWrap: "on" | "off"; minimap: boolean }
      surfaces: "worker" | "panel" | "editor"
    }
  }
  export type HostMethodName = keyof HostMethods

  export type HostMethodFor<S extends HostSurface> = {
    [M in HostMethodName]: S extends HostMethods[M]['surfaces'] ? M : never
  }[HostMethodName]
  export type HostParams<M extends HostMethodName> = HostMethods[M]['params']
  export type HostResult<M extends HostMethodName> = HostMethods[M]['result']
  export type HostCallArgs<M extends HostMethodName> = undefined extends HostParams<M>
    ? [params?: HostParams<M>, options?: HostCallOptions]
    : [params: HostParams<M>, options?: HostCallOptions]
  export type HostApi<S extends HostSurface> = {
    call<M extends HostMethodFor<S>>(method: M, ...args: HostCallArgs<M>): Promise<HostResult<M>>
    has(method: string): boolean
  }

  export type PluginEvents = {
    "workspace.created": { workspaceId: string; workspaceListId?: string; kind: "worktree" | "folder"; path: string; branch: string }
    "workspace.removed": { workspaceId: string; workspaceListId?: string; kind: "worktree" | "folder"; path: string }
    "agent.status.changed": { workspaceId: string | null; workspaceListId?: string; paneKey: string; terminalId?: string; title?: string; state: "working" | "blocked" | "waiting" | "done"; receivedAt: number; mainAgent?: { state: "working" | "blocked" | "waiting" | "done"; outcome?: "success" | "failure" | "cancellation" | "superseded" | "interruption" | "unconfirmed"; stateStartedAt: number }; sessionId?: string }
    "workspace.changed": { context: { workspaceId?: string; branch: string; displayName: string; terminals: { id: string; title?: string }[] } | null }
    "editor.typography.changed": { fontFamily: string; cssFontFamily: string; fontSize: number; fontWeight: string; lineHeight: number; fontLigatures: boolean; wordWrap: "on" | "off"; minimap: boolean }
  }
  export type PluginEventName = keyof PluginEvents

  export type PluginHooks = {
    "terminal.send": { event: { terminalId: string; text: string; enter: boolean; inputKind: "driving" | "orchestration" | "launch" }; result: { deny: string } }
    "workspace.create.before": { event: { kind: "worktree" | "folder"; projectId: string; name: string; branch?: string; base?: string }; result: { deny: string } }
    "workspace.create.after": { event: { workspaceId: string; kind: "worktree" | "folder"; path: string; branch: string }; result: never }
    "agent.launch.before": { event: { agent: string; workspaceId: string | null; workspaceKind: "worktree" | "folder" | null; terminalId?: string; command: string; env: Record<string, string> }; result: { deny: string } }
    "agent.prompt.before": { event: { agent: string | null; terminalId: string; prompt: string; inputKind: "driving" | "orchestration" | "launch" }; result: { deny: string } }
    "agent.tool.before": { event: { agent: string; workspaceId: string | null; terminalId?: string; tool: string; input: JsonValue; callId?: string }; result: { deny: string } }
    "agent.tool.after": { event: { agent: string; workspaceId: string | null; terminalId?: string; tool: string; input: JsonValue; callId?: string; output?: JsonValue }; result: never }
    "editor.save.before": { event: { workspaceId: string | null; path: string; languageId?: string; text: string }; result: { deny: string } }
  }
  export type PluginHookName = keyof PluginHooks
}

declare module 'orca/frame' {
  import type {
    Disposable,
    HostApi,
    HostApiVersion,
    PluginBridgeApi,
    PluginEvents,
    SecretsApi,
    SettingsApi,
    StorageApi
  } from 'orca/host'

  export type FrameTheme = { colorScheme: 'light' | 'dark' }

  export type EditorContent = { kind: 'text'; text: string } | { kind: 'bytes'; bytes: ArrayBuffer }
  export type EditorDocument = {
    readonly version: number
    readonly readOnly: boolean
    readonly content: EditorContent
    readonly fileType?: string
    readonly ancestor?: EditorContent
  }

  export type EditorEdit = { baseVersion: number; content: EditorContent }

  export type FrameEvents = PluginEvents & {
    theme: FrameTheme

    'editor.document': EditorDocument

    'editor.flush': undefined
  }
  export type SaveAsOptions = {
    suggestedName?: string
    mimeType?: string
    data: string | ArrayBuffer | ArrayBufferView
  }
  export type EditorDocumentApi = {
    get(): Promise<EditorDocument>
    onDidChange(handler: (document: EditorDocument) => void): Disposable
    applyEdit(edit: EditorEdit): Promise<null>
    session<T = string>(options?: EditorSessionOptions<T>): Promise<EditorSession<T>>
  }

  export type EditorSessionOptions<T> = {
    decode?: (content: EditorContent) => T
    encode?: (value: T) => EditorContent
    merge?: (base: T, outside: T, mine: T) => T
    debounceMs?: number
  }
  export type EditorSession<T> = {
    readonly value: T
    readonly readOnly: boolean
    change(next: T): void
    flush(): Promise<void>
    onReplace(handler: (value: T) => void): Disposable
    dispose(): void
  }
  export type OrcaFrameApi = {
    readonly api: HostApiVersion
    readonly host: HostApi<'panel' | 'editor'>
    on<E extends keyof FrameEvents>(
      event: E,
      handler: (payload: FrameEvents[E]) => unknown
    ): Disposable
    readonly locale: string
    readonly plugin: PluginBridgeApi
    readonly storage: StorageApi
    readonly settings: SettingsApi
    readonly secrets: SecretsApi
    readonly shell?: {

      openExternal(
        url: string
      ): Promise<{ opened: boolean; reason?: 'cancelled' | 'consent-unavailable' }>
    }
    readonly files?: {
      saveAs(options: SaveAsOptions): Promise<{ status: 'saved' | 'cancelled' }>
    }
    readonly document?: EditorDocumentApi
  }

  global {
    interface Window {
      orca?: import('orca/frame').OrcaFrameApi
    }
    var orca: OrcaFrameApi
  }
}

declare module 'orca/worker' {
  import type {
    Disposable,
    HostApi,
    HostApiVersion,
    JsonValue,
    PluginEventName,
    PluginEvents,
    PluginHookName,
    PluginHooks,
    PluginPanelEvents,
    PluginRequestInput,
    PluginRequestOutput,
    PluginRequests,
    SecretsApi,
    SettingsApi,
    StorageApi,
    Undeclared
  } from 'orca/host'

  export type {
    Disposable,
    HostCallError,
    HostErrorCode,
    JsonValue,
    PluginEventName,
    PluginEvents,
    PluginHookName,
    PluginHooks
  } from 'orca/host'

  export type CommandContext = { signal: AbortSignal }

  export type PanelCaller = { id: string; surface: 'panel' | 'editor'; contributionId: string }

  export type PanelRequestContext = { panel: PanelCaller; signal: AbortSignal }
  export type PanelsApi = {
    handle<K extends keyof PluginRequests>(
      name: K,
      handler: (
        input: PluginRequestInput<K>,
        context: PanelRequestContext
      ) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>
    ): Disposable
    handle<N extends string>(
      name: Undeclared<N, PluginRequests>,
      handler: (input: JsonValue | undefined, context: PanelRequestContext) => unknown
    ): Disposable
    post<K extends keyof PluginPanelEvents>(
      event: K,
      payload: PluginPanelEvents[K],
      options?: { panel?: string }
    ): void
    post<N extends string>(
      event: Undeclared<N, PluginPanelEvents>,
      payload?: JsonValue,
      options?: { panel?: string }
    ): void
  }
  const hookContinue: unique symbol

  export type HookContinue = { readonly [hookContinue]: true }
  export type HookHandler<H extends PluginHookName> = (
    event: PluginHooks[H]['event'],
    next: (event?: PluginHooks[H]['event']) => HookContinue
  ) =>
    | HookContinue
    | PluginHooks[H]['result']
    | void
    | Promise<HookContinue | PluginHooks[H]['result'] | void>
  export type OrcaWorkerApi = {
    readonly api: HostApiVersion
    readonly commands: {

      register(
        commandId: string,
        handler: (args: unknown, context: CommandContext) => unknown
      ): Disposable
    }
    readonly events: {

      on<E extends PluginEventName>(
        event: E,
        handler: (payload: PluginEvents[E]) => void | Promise<void>
      ): Disposable
    }
    readonly hooks: {

      on<H extends PluginHookName>(hook: H, handler: HookHandler<H>): Disposable
    }
    readonly host: HostApi<'worker'>
    readonly panels: PanelsApi
    readonly storage: StorageApi
    readonly settings: SettingsApi
    readonly secrets: SecretsApi
    readonly grantedCapabilities: readonly string[]
    log(message: string): void
  }

  export type Activate = (orca: OrcaWorkerApi) => void | Promise<void>
}

declare module 'orca/testing' {
  import type {
    JsonValue,
    OrcaEvents,
    OrcaNode,
    PanelContext,
    PluginPanelEvents,
    PluginRequestInput,
    PluginRequestOutput,
    PluginRequests,
    Undeclared
  } from 'orca'
  import type {
    OrcaWorkerApi,
    PluginEventName,
    PluginEvents,
    PluginHookName,
    PluginHooks
  } from 'orca/worker'
  import type { EditorContent, OrcaFrameApi } from 'orca/frame'

  export type TestElement = {
    type: string
    key: string | undefined
    role: string
    label: string | undefined
    text: string
    props: Readonly<Record<string, unknown>>
    disabled: boolean
    path: string
  }

  export type TestQuery = {
    type?: string
    role?: string
    text?: string | RegExp
    label?: string | RegExp
    testId?: string
  }
  export type TreeSnapshot = {
    type: string
    key?: string
    props?: Record<string, unknown>
    children?: (TreeSnapshot | string)[]
  }

  export type PanelIssue = { kind: 'plugin' | 'refused'; message: string; stack?: string }
  export type HostError = Error & { code: string; retryable: boolean; retryAfterMs?: number }

  export type MockHostRefusal = { method: string; code: string; message: string }
  export type MockHost = {
    readonly calls: readonly { method: string; params: unknown }[]
    readonly refusals: readonly MockHostRefusal[]
    callsOf(method: string): unknown[]
    respond(method: string, result: unknown): void
    data(): {
      storage: Record<string, unknown>
      settings: Record<string, unknown>
      secrets: Record<string, unknown>
    }
  }

  export type MockRequests = {
    [K in keyof PluginRequests]?:
      | PluginRequestOutput<K>
      | ((input: PluginRequestInput<K>) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>)
  } & Record<string, unknown>
  export type MockHostOptions = {
    capabilities?: readonly string[]
    results?: Record<string, unknown>
    requests?: MockRequests
    storage?: Record<string, JsonValue>
    settings?: Record<string, JsonValue>
    secrets?: Record<string, string>
  }

  export function mockHost(options?: MockHostOptions): MockHost
  export function hostError(code: string, message?: string, retryAfterMs?: number): HostError

  export type MockEditorFile = { text: string } | { bytes: ArrayBuffer | Uint8Array }
  export type MockEditorHostOptions = {
    readOnly?: boolean
    colorScheme?: 'light' | 'dark'
    locale?: string
    fileType?: string
  }
  export type MockEditorEdit = {
    baseVersion: number
    content: EditorContent
    refused?: string
  }
  export type MockEditorHost = {
    readonly orca: OrcaFrameApi
    readonly text: string | undefined
    readonly bytes: Uint8Array | undefined
    readonly version: number
    readonly edits: readonly MockEditorEdit[]
    replace(next: string | ArrayBuffer | Uint8Array): void
    conflictNext(outside?: string | ArrayBuffer | Uint8Array): void
    flush(): Promise<void>
    setTheme(colorScheme: 'light' | 'dark'): void
    dispose(): void
  }

  export function mockEditorHost(
    file: MockEditorFile,
    options?: MockEditorHostOptions
  ): MockEditorHost

  export function stored(value: unknown, version: number): unknown

  export type MountOptions = {
    host?: MockHost
    theme?: 'light' | 'dark'
    locale?: string
    visible?: boolean
    panelId?: string
    persisted?: { plugin?: Record<string, unknown>; workspace?: Record<string, unknown> }
  }
  export type PanelModule = {
    default?: () => OrcaNode
    setup?: (ctx: PanelContext) => void | (() => void)
  }
  type Target = TestElement | TestQuery

  export type TestPanel = {
    readonly host: MockHost
    readonly errors: readonly PanelIssue[]
    readonly warnings: readonly string[]
    readonly refusals: readonly MockHostRefusal[]
    readonly persisted: {
      plugin: Record<string, unknown>
      workspace: Record<string, unknown>
      storage: Record<string, unknown>
    }
    find(query: TestQuery): TestElement | null
    findAll(query: TestQuery): TestElement[]
    tree(): TreeSnapshot | string | null
    summary(): string[]
    press(target: Target): Promise<void>
    type(
      target: Target,
      text: string,
      options?: { replace?: boolean; submit?: boolean }
    ): Promise<void>
    submit(target: Target): Promise<void>
    toggle(target: Target): Promise<void>
    select(target: Target, value: string): Promise<void>
    slide(target: Target, value: number): Promise<void>
    sort(target: Target, column: string): Promise<void>
    selectRows(target: Target, keys: readonly string[]): Promise<void>
    activateRow(target: Target, key: string): Promise<void>
    loadMore(target: Target): Promise<void>
    expand(target: Target, key: string): Promise<void>
    collapse(target: Target, key: string): Promise<void>
    selectItem(target: Target, key: string): Promise<void>
    activateItem(target: Target, key: string): Promise<void>
    expandedOf(target: Target): string[]
    columnsOf(target: Target, view?: { width?: number }): string[]
    rowsOf(target: Target): string[]
    valueOf(target: Target): unknown
    emit<E extends keyof OrcaEvents>(event: E, payload: OrcaEvents[E]): Promise<void>
    post<K extends keyof PluginPanelEvents>(event: K, payload: PluginPanelEvents[K]): Promise<void>
    post<N extends string>(
      event: Undeclared<N, PluginPanelEvents>,
      payload?: JsonValue
    ): Promise<void>
    setVisible(visible: boolean): Promise<void>
    rerender(): Promise<void>
    settled(): Promise<void>
    unmount(): Promise<void>
  }

  export function mount(
    target: PanelModule | (() => OrcaNode),
    options?: MountOptions
  ): Promise<TestPanel>

  export type WorkerModule = {
    default?: (orca: OrcaWorkerApi) => unknown
    deactivate?: () => unknown
    [name: string]: unknown
  }
  export type MountWorkerOptions = {
    host?: MockHost
    events?: readonly string[]
    commands?: readonly string[]
    hooks?: readonly (string | { event: string; onError?: 'pass' | 'deny' })[]
  }

  export type HookDecision<H extends PluginHookName> =
    | { kind: 'continue'; event: PluginHooks[H]['event'] }
    | { kind: 'deny'; reason: string }
  export type TestWorker = {
    readonly host: MockHost
    readonly logs: readonly string[]
    readonly refusals: readonly MockHostRefusal[]
    readonly posts: readonly { event: string; payload?: unknown; panel?: string }[]
    emit<E extends PluginEventName>(event: E, payload: PluginEvents[E]): Promise<void>
    readonly hooks: {

      fire<H extends PluginHookName>(
        hook: H,
        event: PluginHooks[H]['event']
      ): Promise<HookDecision<H>>
    }
    command(commandId: string, args?: unknown): Promise<unknown>
    request<K extends keyof PluginRequests>(
      name: K,
      input?: PluginRequestInput<K>,
      caller?: { panel?: string }
    ): Promise<PluginRequestOutput<K>>
    request<N extends string>(
      name: Undeclared<N, PluginRequests>,
      input?: JsonValue,
      caller?: { panel?: string }
    ): Promise<unknown>
    deactivate(): Promise<void>
  }

  export function mountWorker(
    module: WorkerModule,
    options?: MountWorkerOptions
  ): Promise<TestWorker>

  export type CheckScenario = MockHostOptions & {
    persisted?: MountOptions['persisted']
    theme?: 'light' | 'dark'
    events?: readonly {
      [E in keyof OrcaEvents]: { event: E; payload: OrcaEvents[E] }
    }[keyof OrcaEvents][]
  }

  export function defineCheck<S extends Record<string, CheckScenario>>(scenarios: S): S

  export function test(name: string, fn: () => unknown): Promise<void>
  export function describe(name: string, fn: () => unknown): Promise<void>
  export function beforeEach(fn: () => unknown): void
  export function afterEach(fn: () => unknown): void

  export const assert: {
    (value: unknown, message?: string): asserts value
    ok(value: unknown, message?: string): asserts value
    equal<T>(actual: unknown, expected: T, message?: string): asserts actual is T
    notEqual(actual: unknown, expected: unknown, message?: string): void
    deepEqual<T>(actual: unknown, expected: T, message?: string): asserts actual is T
    notDeepEqual(actual: unknown, expected: unknown, message?: string): void
    match(value: string, pattern: RegExp, message?: string): void
    throws(fn: () => unknown, expected?: RegExp | Error | ((error: unknown) => boolean)): void
    rejects(
      promise: Promise<unknown> | (() => Promise<unknown>),
      expected?: RegExp | Error | ((error: unknown) => boolean)
    ): Promise<void>
    fail(message?: string): never
  }
}
