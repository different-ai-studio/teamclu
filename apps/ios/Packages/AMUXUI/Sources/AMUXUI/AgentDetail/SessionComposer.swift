import SwiftUI
import AMUXCore
import AMUXSharedUI

struct SessionComposer: View {
    @Binding var promptText: String
    @Binding var attachments: [URL]

    let voiceRecorder: VoiceRecorder
    let availableCommands: [SlashCommand]
    let availableMentions: [MentionTarget]
    /// Resolved session id (from `SessionDetailViewModel.session?.sessionId`)
    /// or empty when the composer is hosted by the legacy runtime-only path.
    /// Empty disables uploads — the picker still lets the user attach files
    /// locally, but no Supabase Storage upload is triggered.
    let sessionID: String
    let teamID: String

    /// Ordered list of session agents. Used only as the source of truth for
    /// the order in which selected display names appear in the field's
    /// placeholder; the chip-bar itself is no longer rendered inline.
    let agentChips: [AgentChipBar.AgentChip]
    @Binding var agentChipSelection: Set<String>
    let streamingAgentIDs: Set<String>
    let onAgentInterrupt: (String) -> Void

    /// Full agent list for the AgentsSheet (the modal opened by the [@] button).
    let memberSheetAgents: [MemberSheetAgent]
    /// Resolves the live attachment for a given agent; nil when that agent is
    /// cold for this session. Kept as a closure so the composer doesn't hold a
    /// SwiftData query.
    let attachmentForAgent: (MemberSheetAgent) -> AgentAttachment?
    /// Called when the user selects a different model for an agent in AgentsSheet.
    let onApplyModelForAgent: (MemberSheetAgent, String) -> Void
    /// The session's permission mode and its setter, for AgentsSheet.
    let permissionMode: SessionPermissionMode
    let onSetPermissionMode: (SessionPermissionMode) -> Void

    let onSend: ([URL]) -> Void
    let onAgentMention: (MentionTarget) -> Void

    /// Owned by the host, not by this view. The field sits in the detail
    /// view's bottom `safeAreaInset` — outside the transcript's ScrollView —
    /// so `.scrollDismissesKeyboard` can't reach its focus. Hoisting the
    /// state lets the transcript drop the keyboard on scroll and on tap.
    @FocusState.Binding var inputFocused: Bool

    @State private var showDrawer = false
    @State private var showAgentsSheet = false
    @State private var slashCandidates: [SlashCommand] = []
    @State private var mentionCandidates: [MentionTarget] = []
    @State private var uploadingAttachments: [String: AttachmentUpload] = [:]
    /// The pasteboard holds an image. Read through `hasImages`, which does
    /// not trigger the system paste prompt; the bytes are only read by the
    /// `PasteButton`, which the user taps.
    @State private var pasteboardHasImage = false
    /// Lazily created on first sheet present; nil before the modelContext is
    /// available or when the SupabaseProjectConfiguration lookup fails (in
    /// which case the drawer falls back to no-op upload behavior).
    @State private var uploadManager: AttachmentUploadManager?
    @Environment(\.modelContext) private var modelContext

    private static let trayTransition = AnyTransition.move(edge: .bottom).combined(with: .opacity)
    private static let buttonSwapTransition = AnyTransition.scale(scale: 0.6).combined(with: .opacity)

    private var failedUploadCount: Int {
        uploadingAttachments.values.filter { $0.uploadState == .failed }.count
    }

    private var hasText: Bool {
        !promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var rightButton: ComposerRightButton {
        ComposerState.rightButton(
            hasText: hasText,
            hasAttachments: !attachments.isEmpty,
            voiceState: voiceRecorder.state
        )
    }

    private var inputMode: ComposerInputMode {
        ComposerState.inputMode(voiceState: voiceRecorder.state)
    }

    private var slashPrefix: String? {
        guard let first = promptText.first, first == "/" else { return nil }
        let rest = promptText.dropFirst()
        guard rest.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" }) else {
            return nil
        }
        return String(rest)
    }

    /// Active `@<query>` token at the end of `promptText`, if any. Returns
    /// the substring after the trailing `@` (possibly empty), or nil if no
    /// in-progress mention is being typed. Anchored to end-of-string so the
    /// popup auto-closes once the user types whitespace or moves on.
    private var mentionQuery: String? {
        guard !promptText.isEmpty else { return nil }
        // Walk back from the end collecting word-token characters until we
        // hit either an `@` (mention starts) or anything else (no mention).
        var query = ""
        for ch in promptText.reversed() {
            if ch == "@" {
                let beforeIndex = promptText.index(promptText.endIndex, offsetBy: -(query.count + 1))
                if beforeIndex == promptText.startIndex { return query }
                let prev = promptText[promptText.index(before: beforeIndex)]
                if prev.isWhitespace || prev.isPunctuation || prev.isNewline { return query }
                return nil
            }
            if ch.isLetter || ch.isNumber || ch == "_" || ch == "-" || ch == "." {
                query.insert(ch, at: query.startIndex)
                continue
            }
            return nil
        }
        return nil
    }

    var body: some View {
        VStack(spacing: 6) {
            if !slashCandidates.isEmpty {
                SlashCommandsPopup(
                    candidates: slashCandidates,
                    onTap: { cmd in
                        promptText = "/\(cmd.name) "
                        slashCandidates = []
                    }
                )
                .padding(.horizontal, 16)
                .animation(AMUXAnimation.fast, value: slashCandidates)
                .transition(Self.trayTransition)
            }
            if !mentionCandidates.isEmpty {
                MentionsPopup(
                    candidates: mentionCandidates,
                    onTap: { target in pickMention(target) }
                )
                // Same inset as the composer pill, so the card sits flush
                // over it.
                .padding(.horizontal, 12)
                .animation(AMUXAnimation.fast, value: mentionCandidates)
                .transition(Self.trayTransition)
            }

            // SwiftUI's TextField pastes text only. While typing with an image
            // on the pasteboard, offer to attach it — as IM apps do.
            if pasteboardHasImage && inputFocused {
                HStack {
                    PasteButton(supportedContentTypes: [.image]) { providers in
                        pasteImages(from: providers)
                    }
                    .labelStyle(.titleAndIcon)
                    .buttonBorderShape(.capsule)
                    .controlSize(.small)
                    .tint(Color.amux.onyx)
                    .accessibilityIdentifier("composer.pasteImageButton")
                    Spacer()
                }
                .padding(.horizontal, 16)
                .transition(Self.trayTransition)
            }

            // Attachment thumbnails pre-send tray.
            if !attachments.isEmpty {
                VStack(spacing: 6) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 10) {
                        ForEach(attachments, id: \.self) { url in
                            AttachmentThumbnailTile(
                                url: url,
                                upload: uploadingAttachments[url.absoluteString],
                                onRetry: { retryAttachment(url) },
                                onRemove: { discardAttachment(url) }
                            )
                            .accessibilityIdentifier("composer.attachmentTile")
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 4)
                }
                if uploadingAttachments.values.contains(where: { $0.uploadState == .failed }) {
                    Text("An attachment failed to upload. Tap it to retry, or remove it.")
                        .font(.caption)
                        .foregroundStyle(Color.amux.cinnabarDeep)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 16)
                }
                }
                .transition(Self.trayTransition)
            }

            composerBar
                .padding(.horizontal, 12)
                // Bottom gap is owned by the host's `safeAreaInset` — it has
                // to differ between resting (measured from the screen edge)
                // and keyboard-up (measured from the keyboard).
                .padding(.top, 8)
        }
        // Appear / disappear for the popups, paste chip and tray. On the
        // parent, keyed on whether each is shown: an `.animation` inside the
        // `if` never sees its own insertion or removal.
        .animation(AMUXAnimation.fast, value: slashCandidates.isEmpty)
        .animation(AMUXAnimation.fast, value: mentionCandidates.isEmpty)
        .animation(AMUXAnimation.fast, value: pasteboardHasImage && inputFocused)
        .animation(AMUXAnimation.fast, value: attachments)
        .onChange(of: promptText) { _, _ in
            recomputeSlashCandidates()
            recomputeMentionCandidates()
        }
        .onChange(of: availableCommands) { _, _ in recomputeSlashCandidates() }
        .sensoryFeedback(trigger: failedUploadCount) { old, new in new > old ? .error : nil }
        .onChange(of: inputFocused) { _, _ in refreshPasteboardImageFlag() }
        .onReceive(NotificationCenter.default.publisher(for: UIPasteboard.changedNotification)) { _ in
            refreshPasteboardImageFlag()
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            // Copied in another app: `changedNotification` only fires for
            // changes made while this app is running.
            refreshPasteboardImageFlag()
        }
        .onChange(of: availableMentions) { _, _ in recomputeMentionCandidates() }
        .onChange(of: voiceRecorder.state) { _, newState in
            if newState == .done {
                let text = voiceRecorder.transcribedText ?? ""
                if !text.isEmpty {
                    // Appended, not assigned: dictating after typing used to
                    // wipe what was already in the field.
                    let draft = promptText.trimmingCharacters(in: .whitespacesAndNewlines)
                    promptText = draft.isEmpty ? text : draft + " " + text
                }
                voiceRecorder.reset()
            }
        }
        .sheet(isPresented: $showDrawer) {
            ComposerPlusSheet { urls in
                for url in urls { addAttachment(url) }
            }
            .presentationDetents([.height(ComposerPlusSheet.preferredHeight)])
            .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showAgentsSheet) {
            AgentsSheet(
                agents: memberSheetAgents,
                selection: $agentChipSelection,
                streamingAgentIDs: streamingAgentIDs,
                attachmentForAgent: attachmentForAgent,
                onApplyModel: onApplyModelForAgent,
                onInterrupt: { agent in
                    onAgentInterrupt(agent.id)
                },
                permissionMode: permissionMode,
                onSetPermissionMode: onSetPermissionMode
            )
        }
    }

    // MARK: - One-row bar

    private static let inputFontSize: CGFloat = 16

    /// After 灵光's bar: one tall pill — `+` · the field (or the waveform) ·
    /// one round button (mic, send, stop) — and the addressed agent's face
    /// beside it, which opens the agents sheet. One line at rest, growing
    /// with the text up to six. Who the message goes to is on the face and
    /// in the placeholder, so it takes no row of its own.
    @ViewBuilder
    private var composerBar: some View {
        HStack(alignment: .bottom, spacing: 0) {
                Button {
                    Haptics.tap()
                    showDrawer = true
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 20, weight: .regular))
                        .foregroundStyle(Color.amux.onyx)
                        .frame(width: ComposerMetrics.innerButton, height: ComposerMetrics.innerButton)
                        .contentShape(Circle())
                }
                .buttonStyle(.pressable)
                .accessibilityLabel("Attach")
                .accessibilityIdentifier("composer.plusButton")

                Group {
                    switch inputMode {
                    case .textField:
                        TextField(placeholder, text: $promptText, axis: .vertical)
                            .font(.system(size: Self.inputFontSize))
                            .lineLimit(1...6)
                            .focused($inputFocused)
                            .submitLabel(.return)
                            .accessibilityIdentifier("composer.textField")
                    case .waveform:
                        RecordingWaveform(level: voiceRecorder.audioLevel)
                            .frame(maxWidth: .infinity)
                    }
                }
                .padding(.leading, 4)
                .padding(.vertical, 11)
                .frame(minHeight: ComposerMetrics.innerButton)
                // The whole pill takes the tap, not just the line of text.
                .contentShape(Rectangle())
                .onTapGesture { inputFocused = true }

                rightButtonView
                    .animation(AMUXAnimation.fast, value: rightButton)

                // Inside the pill, flush right; the negative padding keeps
                // the row at the buttons' height so the pill stays 56 tall.
                agentDisc
                    .padding(.leading, 2)
                    .padding(.trailing, ComposerMetrics.discInset - 6)
                    .padding(.vertical, -(ComposerMetrics.discDiameter - ComposerMetrics.innerButton) / 2)
        }
        .padding(.horizontal, 6)
        .padding(.vertical, (ComposerMetrics.barHeight - ComposerMetrics.innerButton) / 2)
        .liquidGlass(in: RoundedRectangle(cornerRadius: ComposerMetrics.barHeight / 2, style: .continuous))
    }

    /// "Message ios-e2e-agent" while an agent is addressed, so the target
    /// reads before typing; the plain prompt when the message goes only to
    /// the people here.
    private var placeholder: String {
        if let label = agentButtonLabelText {
            return String(localized: "Message \(label)…")
        }
        return String(localized: "Send a message…")
    }

    /// The first addressed agent's face, `+N` for the rest; a placeholder
    /// glyph when the message goes only to the people here.
    private var agentDisc: some View {
        let selected = agentChips.filter { agentChipSelection.contains($0.id) }
        let first = selected.first.map { ComposerAgentButton.Agent(id: $0.id, displayName: $0.displayName) }
        return ComposerAgentButton(
            agent: first,
            extraCount: max(0, selected.count - 1),
            accessibilityLabel: Text("Agents, \(selected.count) selected"),
            action: {
                // Put the keyboard away before the sheet comes up. TestFlight
                // build 89 crashed in UIKit (BSSimpleAssertion from
                // UIScrollToDismissSupport, Sentry TEAMCLU-IOS-1D) when the
                // keyboard reloaded its input views under this sheet right
                // after a rotation. A mitigation, not a confirmed fix.
                inputFocused = false
                showAgentsSheet = true
            }
        )
        .accessibilityIdentifier("composer.agentButton")
    }

    /// Selected agents' names for the placeholder ("alice", "alice ×2"); nil
    /// when none are selected.
    private var agentButtonLabelText: String? {
        AgentButtonLabel.text(selectedDisplayNamesInOrder: orderedSelectedAgentDisplayNames())
    }

    /// Returns display names of selected agents in a stable order
    /// (preserving the order they appear in `agentChips`).
    private func orderedSelectedAgentDisplayNames() -> [String] {
        agentChips
            .filter { agentChipSelection.contains($0.id) }
            .map { $0.displayName }
    }

    @ViewBuilder
    private var rightButtonView: some View {
        switch rightButton {
        case .stopRecording:
            Button {
                Haptics.tap()
                voiceRecorder.stopRecording()
            } label: {
                Image(systemName: "stop.fill")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: ComposerMetrics.innerButton, height: ComposerMetrics.innerButton)
                    .background(Circle().fill(Color.amux.cinnabarDeep))
                    .contentShape(Circle())
            }
            .buttonStyle(.pressable)
            .accessibilityLabel("Stop recording")
            .accessibilityIdentifier("composer.stopRecordingButton")
            .transition(Self.buttonSwapTransition)

        case .send:
            let hasFailedAttachments = uploadingAttachments.values.contains { $0.uploadState == .failed }
            let hasUploadingAttachments = uploadingAttachments.values.contains { $0.uploadState == .uploading }

            Button {
                if !hasUploadingAttachments, !hasFailedAttachments {
                    let storageURLs = uploadingAttachments.values
                        .compactMap { $0.storageURL }
                        .compactMap { URL(string: $0) }
                    // The bubble shows each picture from the file on this
                    // phone, not by downloading what was just uploaded.
                    for (local, upload) in uploadingAttachments {
                        guard let remote = upload.storageURL.flatMap(URL.init(string:)),
                              let file = URL(string: local), file.isFileURL
                        else { continue }
                        IdeaThumbnailLoader.localCopies.register(file, for: remote)
                    }
                    // The keyboard stays up, as in IM apps. What dropping
                    // focus used to buy — the IME committing marked text
                    // (pinyin mid-composition), so the host's
                    // `promptText = ""` empties the field for real — comes
                    // from committing it explicitly, then handing off on the
                    // next turn of the run loop once the binding has the
                    // committed text.
                    let committed = ComposerIME.commitMarkedText()
                    Haptics.tap()
                    let send = {
                        onSend(storageURLs)
                        // The host clears the `attachments` tray; these are
                        // the matching upload records. Without this they ride
                        // along as storage URLs on the *next* message too.
                        uploadingAttachments = [:]
                    }
                    if committed {
                        DispatchQueue.main.async { send() }
                    } else {
                        send()
                    }
                }
            } label: {
                // Filled, in the brand red, as IM send buttons are: the one
                // thing on the bar that acts the moment it is tapped.
                Image(systemName: "arrow.up")
                    .font(.system(size: 17, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: ComposerMetrics.innerButton, height: ComposerMetrics.innerButton)
                    .background(Circle().fill(Color.amux.cinnabar))
                    .opacity(hasUploadingAttachments || hasFailedAttachments ? 0.35 : 1)
                    .contentShape(Circle())
            }
            .buttonStyle(.pressable)
            // A failed upload blocks sending rather than going out silently
            // without that file; its tile retries on tap or can be removed.
            .disabled(hasUploadingAttachments || hasFailedAttachments)
            .accessibilityLabel("Send")
            .accessibilityIdentifier("composer.sendButton")
            .transition(Self.buttonSwapTransition)

        case .mic:
            Button {
                Haptics.tap()
                voiceRecorder.startRecording()
            } label: {
                Image(systemName: "mic")
                    .font(.system(size: 20, weight: .regular))
                    .foregroundStyle(Color.amux.onyx)
                    .frame(width: ComposerMetrics.innerButton, height: ComposerMetrics.innerButton)
                    .contentShape(Circle())
            }
            .buttonStyle(.pressable)
            .accessibilityLabel("Voice input")
            .accessibilityIdentifier("composer.micButton")
            .transition(Self.buttonSwapTransition)
        }
    }

    /// Returns a cached AttachmentUploadManager, building one on first call
    /// from `Bundle.main`'s Supabase config. Returns nil when sessionID is
    /// empty (legacy runtime-only flow has no session to upload against) or
    /// when the Supabase config can't be resolved — drawer falls back to
    /// no-op upload behavior in either case.
    private func ensureUploadManager() -> AttachmentUploadManager? {
        guard !sessionID.isEmpty else { return nil }
        if let existing = uploadManager { return existing }
        guard let mgr = try? AttachmentUploadManager.fromMainBundle(modelContext: modelContext) else {
            return nil
        }
        uploadManager = mgr
        return mgr
    }

    private func refreshPasteboardImageFlag() {
        pasteboardHasImage = UIPasteboard.general.hasImages
    }

    /// Pasted images go the same way as library photos: downscaled and
    /// re-encoded, into the tray, uploading right away.
    private func pasteImages(from providers: [NSItemProvider]) {
        for provider in providers {
            _ = provider.loadDataRepresentation(for: .image) { data, _ in
                guard let data else { return }
                Task { @MainActor in addImageAttachment(data) }
            }
        }
    }

    private func addImageAttachment(_ data: Data) {
        Task {
            // Decode + re-encode off the main actor.
            let url = await Task.detached(priority: .userInitiated) {
                ChatImagePreparation.writeTemporary(data, prefix: "pasted")
            }.value
            guard let url else { return }
            addAttachment(url)
        }
    }

    /// Into the tray, uploading right away (when there is a session to
    /// upload against).
    private func addAttachment(_ url: URL) {
        guard !attachments.contains(url) else { return }
        attachments.append(url)
        guard let uploadManager = ensureUploadManager() else { return }
        Task {
            guard let upload = try? await uploadManager.startUpload(
                filePath: url,
                messageID: UUID().uuidString.lowercased(),
                sessionID: sessionID,
                teamID: teamID
            ) else { return }
            // Removed from the tray while the upload was starting: drop it.
            guard attachments.contains(url) else { return }
            uploadingAttachments[url.absoluteString] = upload
        }
    }

    private func retryAttachment(_ url: URL) {
        guard let upload = uploadingAttachments[url.absoluteString],
              upload.uploadState == .failed,
              let uploadManager = ensureUploadManager()
        else { return }
        Haptics.tap()
        let attachmentID = upload.attachmentID
        Task {
            try? await uploadManager.retryUpload(
                attachmentID: attachmentID, filePath: url, teamID: teamID
            )
        }
    }

    /// Forget an attachment the user pulled out of the tray. The tray binding
    /// is only half of it: the send button builds its storage URLs from
    /// `uploadingAttachments`, so a record left behind re-attaches a file that
    /// was explicitly removed. Deleting the row also aborts an upload still in
    /// flight — `performUpload` re-fetches by id at each step and bails once
    /// the row is gone, before the bytes reach the network.
    private func discardAttachment(_ url: URL) {
        attachments.removeAll { $0 == url }
        guard let upload = uploadingAttachments.removeValue(forKey: url.absoluteString) else { return }
        modelContext.delete(upload)
        try? modelContext.save()
    }

    private func recomputeSlashCandidates() {
        if let prefix = slashPrefix {
            let lower = prefix.lowercased()
            slashCandidates = Array(
                availableCommands
                    .filter { $0.name.lowercased().hasPrefix(lower) }
                    .prefix(5)
            )
        } else {
            slashCandidates = []
        }
    }

    private func recomputeMentionCandidates() {
        guard let query = mentionQuery else {
            mentionCandidates = []
            return
        }
        mentionCandidates = Array(
            MentionCandidateFilter.filter(
                all: availableMentions,
                query: query,
                selectedAgentIDs: agentChipSelection
            )
            .prefix(5)
        )
    }

    private func pickMention(_ target: MentionTarget) {
        guard let query = mentionQuery else { return }
        let dropCount = query.count + 1   // +1 for the `@`
        let head = String(promptText.dropLast(dropCount))
        switch target.kind {
        case .member:
            // Inline body token — survives in the message text and visible
            // to the human collaborator's eyes while typing.
            promptText = head + "@\(target.displayName) "
        case .agent:
            // Drop the `@<query>` trigger from the visible input. The chip
            // card above the composer is the in-flight routing indicator;
            // the body gets the desktop's `[Mentioned agents: …]` line at
            // send time (composeBodyWithMentions in the viewmodel) so the
            // sent bubble preserves the mention without cluttering the
            // typing surface.
            promptText = head
            onAgentMention(target)
        }
        mentionCandidates = []
    }
}

struct AttachmentThumbnailTile: View {
    let url: URL
    let upload: AttachmentUpload?
    let onRetry: () -> Void
    let onRemove: () -> Void

    private static let imageExts: Set<String> = [
        "jpg", "jpeg", "png", "heic", "heif", "gif", "webp", "bmp", "tiff"
    ]

    @State private var thumbnail: UIImage?

    private var isImage: Bool {
        Self.imageExts.contains(url.pathExtension.lowercased())
    }

    private var uploadState: UploadState? { upload?.uploadState }
    private var progress: Double { upload?.progress ?? 0 }

    var body: some View {
        ZStack(alignment: .topTrailing) {
            tileBody
                .frame(width: 56, height: 56)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(Color.primary.opacity(0.06), lineWidth: 0.5)
                )
                .overlay(progressOverlay)
                .onTapGesture { if uploadState == .failed { onRetry() } }
                .accessibilityAddTraits(uploadState == .failed ? .isButton : [])
                .accessibilityLabel(uploadState == .failed ? Text("Upload failed, tap to retry") : Text(url.lastPathComponent))

            Button(action: onRemove) {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .symbolRenderingMode(.palette)
                    .foregroundStyle(.white, Color.black.opacity(0.55))
            }
            .buttonStyle(.pressable)
            .offset(x: 4, y: -4)
            .accessibilityLabel("Remove attachment")
        }
        .task(id: url) {
            guard isImage, thumbnail == nil else { return }
            thumbnail = await loadThumbnail(from: url)
        }
    }

    @ViewBuilder
    private var tileBody: some View {
        if isImage, let image = thumbnail {
            Image(uiImage: image)
                .resizable()
                .scaledToFill()
        } else {
            ZStack {
                Color.secondary.opacity(0.12)
                VStack(spacing: 2) {
                    Image(systemName: isImage ? "photo" : "doc")
                        .font(.system(size: 18, weight: .regular))
                        .foregroundStyle(.secondary)
                    let ext = url.pathExtension.uppercased()
                    if !ext.isEmpty {
                        Text(ext)
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var progressOverlay: some View {
        switch uploadState {
        case .uploading, .pending:
            ZStack {
                Color.black.opacity(0.35)
                ProgressView(value: progress)
                    .progressViewStyle(.linear)
                    .tint(.white)
                    .frame(width: 40)
            }
        case .failed:
            ZStack {
                Color.black.opacity(0.45)
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(.red)
            }
        case .completed, .none:
            EmptyView()
        }
    }

    private func loadThumbnail(from url: URL) async -> UIImage? {
        await Task.detached(priority: .utility) {
            guard let data = try? Data(contentsOf: url),
                  let image = UIImage(data: data) else { return nil }
            let target: CGFloat = 168 // 56pt * ~3x for retina
            let size = image.size
            let scale = max(target / size.width, target / size.height)
            let newSize = CGSize(width: size.width * scale, height: size.height * scale)
            let renderer = UIGraphicsImageRenderer(size: newSize)
            return renderer.image { _ in
                image.draw(in: CGRect(origin: .zero, size: newSize))
            }
        }.value
    }
}


/// Commits the focused field's IME marked text (pinyin still being
/// composed) without resigning first responder, so a send can keep the
/// keyboard up and still clear the field.
@MainActor
enum ComposerIME {
    /// True when there was marked text to commit.
    @discardableResult
    static func commitMarkedText() -> Bool {
        guard let input = FirstResponderProbe.current() as? UITextInput,
              input.markedTextRange != nil else { return false }
        input.unmarkText()
        return true
    }
}

@MainActor
private enum FirstResponderProbe {
    nonisolated(unsafe) static weak var found: UIResponder?

    static func current() -> UIResponder? {
        found = nil
        UIApplication.shared.sendAction(#selector(UIResponder.amuxReportFirstResponder), to: nil, from: nil, for: nil)
        return found
    }
}

extension UIResponder {
    @objc fileprivate func amuxReportFirstResponder() {
        FirstResponderProbe.found = self
    }
}
