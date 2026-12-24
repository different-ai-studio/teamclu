import SwiftUI
import QuickLook
import AMUXCore
import AMUXSharedUI

/// A document in the detail column: downloaded on open, markdown and plain
/// text rendered in place, everything else in an embedded QuickLook. The
/// phone opens the same file as a sheet from `TeamDocumentsScreen`.
struct TeamDocumentDetailView: View {
    let file: TeamDocumentFile
    let teamID: String?
    let repository: (any TeamDocumentRepository)?

    private enum Phase {
        case loading
        case text(String, isMarkdown: Bool, URL)
        case quickLook(URL)
        case failed(String)
    }

    @State private var phase: Phase = .loading

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color.amux.mist)
            .navigationTitle(file.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(Color.amux.mist, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbar {
                if let url = localURL {
                    ToolbarItem(placement: .topBarTrailing) {
                        ShareLink(item: url) {
                            Image(systemName: "square.and.arrow.up")
                                .foregroundStyle(Color.amux.basalt)
                        }
                        .accessibilityIdentifier("documents.detail.share")
                    }
                }
            }
            .task(id: file.path) { await load() }
    }

    @ViewBuilder
    private var content: some View {
        switch phase {
        case .loading:
            ProgressView().tint(Color.amux.basalt)
        case .text(let text, let isMarkdown, _):
            ScrollView {
                Group {
                    if isMarkdown {
                        MarkdownRenderer(content: text)
                    } else {
                        Text(text)
                            .font(.system(size: 13, design: .monospaced))
                            .foregroundStyle(Color.amux.onyx)
                            .textSelection(.enabled)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(20)
            }
        case .quickLook(let url):
            EmbeddedQuickLook(url: url)
        case .failed(let message):
            ContentUnavailableView("无法打开", systemImage: "doc",
                                   description: Text(message))
        }
    }

    private var localURL: URL? {
        switch phase {
        case .text(_, _, let url), .quickLook(let url): url
        default: nil
        }
    }

    private func load() async {
        phase = .loading
        guard let repository, let teamID else {
            phase = .failed("未加入团队。")
            return
        }
        do {
            let download = try await repository.download(teamID: teamID, path: file.path)
            let local = try await TeamDocumentDownloader.fetch(download.downloadURL, fileName: file.name)
            if try TeamDocumentDownloader.isLegacyEncrypted(local) {
                phase = .failed("此文件为旧版加密格式，请在桌面端打开")
                return
            }
            let kind = TeamDocumentContent.kind(forFileNamed: file.name)
            if kind != .quickLook,
               let data = try? Data(contentsOf: local),
               let text = TeamDocumentContent.inlineText(data, kind: kind) {
                phase = .text(text, isMarkdown: kind == .markdown, local)
            } else {
                phase = .quickLook(local)
            }
        } catch is CancellationError {
            return
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }
}

/// QuickLook as a view rather than a modal, for one local file.
private struct EmbeddedQuickLook: UIViewControllerRepresentable {
    let url: URL

    func makeCoordinator() -> Coordinator { Coordinator(url: url) }

    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }

    func updateUIViewController(_ controller: QLPreviewController, context: Context) {
        guard context.coordinator.url != url else { return }
        context.coordinator.url = url
        controller.reloadData()
    }

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        var url: URL
        init(url: URL) { self.url = url }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
            url as NSURL
        }
    }
}
