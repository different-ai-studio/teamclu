import SwiftUI
import SwiftData
import AMUXCore
import AMUXSharedUI

/// The detail column's pages for the team catalogs (技能 / MCP / 密钥保险箱).
/// Read-only like the lists: installing and editing happen on a desktop.

struct TeamSkillDetailView: View {
    let skill: TeamSkillRecord
    let teamID: String?
    let actorID: String?
    let repository: (any TeamResourceRepository)?

    @Query private var actors: [CachedActor]
    @State private var detail: TeamSkillDetail?
    @State private var loadFailed = false
    /// The version whose SKILL.md is shown: the viewer's installed one, else
    /// the latest; tapping a version row switches it.
    @State private var shownVersion: Int?
    @State private var markdown: SkillMarkdownState = .loading

    private enum SkillMarkdownState: Equatable {
        case loading
        case loaded(String)
        case missing
        case failed(String)
    }

    private var defaultVersion: Int { skill.installedVersion ?? skill.latestVersion }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                TeamResourceDetailHeader(symbol: "sparkles",
                                         title: detail?.displayName ?? skill.slug,
                                         subtitle: detail?.displayName == nil ? nil : skill.slug,
                                         summary: skill.summary)
                usage
                skillFile
                infoCard
                versionsSection
                TeamResourceDetailFootnote(text: "安装与更新请在桌面端操作。")
            }
            .padding(.vertical, 16)
        }
        .background(Color.amux.mist)
        .navigationTitle(skill.slug)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(Color.amux.mist, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .task(id: skill.id) { await load() }
        .task(id: shownVersion ?? defaultVersion) { await loadMarkdown(version: shownVersion ?? defaultVersion) }
    }

    private var skillFile: some View {
        VStack(alignment: .leading, spacing: 8) {
            // Not `HaiSectionLabel`: it uppercases, and this is a file name.
            HStack(spacing: 6) {
                Text(verbatim: "SKILL.md")
                    .font(.system(size: 11, weight: .semibold))
                    .tracking(0.6)
                    .foregroundStyle(Color.amux.basalt.opacity(0.7))
                Text(verbatim: "v\(shownVersion ?? defaultVersion)")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(Color.amux.slate)
            }
            .padding(.horizontal, 24)
            HaiPaperCard {
                Group {
                    switch markdown {
                    case .loading:
                        ProgressView().tint(Color.amux.basalt)
                            .frame(maxWidth: .infinity, minHeight: 80)
                    case .loaded(let text):
                        MarkdownRenderer(content: text)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                    case .missing:
                        Text("这个版本的包里没有 SKILL.md。")
                            .font(.system(size: 13))
                            .foregroundStyle(Color.amux.slate)
                    case .failed(let message):
                        Text(message)
                            .font(.system(size: 13))
                            .foregroundStyle(Color.amux.slate)
                    }
                }
                .padding(14)
            }
            .accessibilityIdentifier("skills.detail.skillFile")
        }
    }

    @ViewBuilder
    private var usage: some View {
        let whenNot = detail?.whenNotToUse ?? ""
        if !skill.whenToUse.isEmpty || !whenNot.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                HaiSectionLabel("用法")
                HaiPaperCard {
                    if !skill.whenToUse.isEmpty {
                        TeamResourceTextBlock(label: "何时使用", text: skill.whenToUse)
                    }
                    if !skill.whenToUse.isEmpty && !whenNot.isEmpty { TeamResourceDivider() }
                    if !whenNot.isEmpty {
                        TeamResourceTextBlock(label: "何时不用", text: whenNot)
                    }
                }
            }
        }
    }

    private var infoCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            HaiSectionLabel("信息")
            HaiPaperCard {
                HaiSheetRow(label: "状态", value: statusLabel)
                TeamResourceDivider()
                HaiSheetRow(label: "分类", value: skill.category)
                TeamResourceDivider()
                HaiSheetRow(label: "最新版本", value: "v\(skill.latestVersion)")
                TeamResourceDivider()
                HaiSheetRow(label: "我的安装", value: installLabel, valueIsMuted: !skill.installed)
                if let owner = detail?.ownerActorID.flatMap(name(of:)) {
                    TeamResourceDivider()
                    HaiSheetRow(label: "负责人", value: owner)
                }
                if let requires = detail?.requires, !requires.isEmpty {
                    TeamResourceDivider()
                    HaiSheetRow(label: "依赖", value: requires.joined(separator: "、"))
                }
                if let updated = detail?.updatedAt {
                    TeamResourceDivider()
                    HaiSheetRow(label: "更新于",
                                value: updated.formatted(date: .abbreviated, time: .shortened),
                                valueIsMuted: true)
                }
            }
        }
    }

    @ViewBuilder
    private var versionsSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HaiSectionLabel("版本")
            if let versions = detail?.versions, !versions.isEmpty {
                HaiPaperCard {
                    ForEach(Array(versions.enumerated()), id: \.element.id) { index, version in
                        Button { shownVersion = version.version } label: {
                            versionRow(version)
                                .background(Color.amux.onyx.opacity(
                                    version.version == (shownVersion ?? defaultVersion) ? 0.05 : 0))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        if index < versions.count - 1 { TeamResourceDivider() }
                    }
                }
            } else {
                Text(loadFailed ? "版本记录加载失败。" : (detail == nil ? "载入中…" : "还没有发布过版本。"))
                    .font(.system(size: 13))
                    .foregroundStyle(Color.amux.slate)
                    .padding(.horizontal, 24)
            }
        }
    }

    private func versionRow(_ version: TeamSkillVersionRecord) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text("v\(version.version)")
                    .font(.system(size: 14, weight: .semibold).monospacedDigit())
                    .foregroundStyle(Color.amux.onyx)
                if version.version == skill.installedVersion {
                    TeamResourceTag(text: "已安装")
                }
                Spacer(minLength: 8)
                if let date = version.createdAt {
                    Text(date.formatted(date: .abbreviated, time: .omitted))
                        .font(.system(size: 12))
                        .foregroundStyle(Color.amux.slate)
                }
            }
            if !version.changelog.isEmpty {
                Text(version.changelog)
                    .font(.system(size: 13))
                    .foregroundStyle(Color.amux.basalt)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let author = version.createdBy.flatMap(name(of:)) {
                Text(author)
                    .font(.system(size: 11.5))
                    .foregroundStyle(Color.amux.slate)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var statusLabel: String {
        switch skill.status {
        case "draft": "草稿"
        case "deprecated": "已弃用"
        default: "已发布"
        }
    }

    private var installLabel: String {
        guard skill.installed else { return "未安装" }
        var parts: [String] = []
        if let v = skill.installedVersion { parts.append("v\(v)") }
        switch skill.installScope {
        case "global": parts.append("全局")
        case "workspace": parts.append("工作区")
        default: break
        }
        if skill.hasUpdate { parts.append("有更新") }
        return parts.isEmpty ? "已安装" : parts.joined(separator: " · ")
    }

    private func name(of actorID: String) -> String? {
        actors.first { $0.actorId == actorID }?.displayName
    }

    private func loadMarkdown(version: Int) async {
        guard let repository, let teamID, !teamID.isEmpty else {
            markdown = .failed("未加入团队。")
            return
        }
        markdown = .loading
        do {
            if let text = try await repository.skillMarkdown(teamID: teamID, slug: skill.slug, version: version) {
                let body = skillMarkdownBody(text)
                markdown = body.isEmpty ? .missing : .loaded(body)
            } else {
                markdown = .missing
            }
        } catch is CancellationError {
        } catch {
            markdown = .failed(error.localizedDescription)
        }
    }

    private func load() async {
        guard let repository, let teamID, !teamID.isEmpty else { loadFailed = true; return }
        do {
            detail = try await repository.skillDetail(teamID: teamID, slug: skill.slug, actorID: actorID)
            loadFailed = false
        } catch is CancellationError {
        } catch {
            loadFailed = true
        }
    }
}

struct TeamMcpServerDetailView: View {
    let server: TeamMcpServerRecord

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                TeamResourceDetailHeader(symbol: "powerplug",
                                         title: server.name,
                                         subtitle: nil,
                                         summary: server.description ?? "")
                VStack(alignment: .leading, spacing: 8) {
                    HaiSectionLabel("连接")
                    HaiPaperCard {
                        HaiSheetRow(label: "方式", value: server.transport == "remote" ? "远程（URL）" : "本地（命令）")
                        if let target = server.command ?? server.url, !target.isEmpty {
                            TeamResourceDivider()
                            TeamResourceTextBlock(label: server.url != nil ? "地址" : "命令",
                                                  text: target, isCode: true)
                        }
                    }
                }
                VStack(alignment: .leading, spacing: 8) {
                    HaiSectionLabel("我的安装")
                    HaiPaperCard {
                        HaiSheetRow(label: "状态", value: server.installed ? "已安装" : "未安装",
                                    valueIsMuted: !server.installed)
                    }
                }
                TeamResourceDetailFootnote(text: "安装与配置请在桌面端操作；密钥只以 ${KEY} 占位，值在密钥保险箱里。")
            }
            .padding(.vertical, 16)
        }
        .background(Color.amux.mist)
        .navigationTitle(server.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(Color.amux.mist, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
    }
}

struct TeamEnvKeyDetailView: View {
    let key: TeamEnvSecretRecord

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                TeamResourceDetailHeader(symbol: "cube",
                                         title: key.keyId,
                                         subtitle: nil,
                                         summary: "",
                                         titleIsCode: true)
                VStack(alignment: .leading, spacing: 8) {
                    HaiSectionLabel("信息")
                    HaiPaperCard {
                        HaiSheetRow(label: "范围", value: "全团队共享")
                        TeamResourceDivider()
                        HaiSheetRow(label: "值", value: "已加密", valueIsMuted: true)
                        if let updated = key.updatedAt {
                            TeamResourceDivider()
                            HaiSheetRow(label: "更新于",
                                        value: updated.formatted(date: .abbreviated, time: .shortened),
                                        valueIsMuted: true)
                        }
                    }
                }
                VStack(alignment: .leading, spacing: 8) {
                    HaiSectionLabel("引用方式")
                    HaiPaperCard {
                        TeamResourceTextBlock(label: "在 MCP 配置里写", text: "${\(key.keyId)}", isCode: true)
                    }
                }
                TeamResourceDetailFootnote(text: "值只能在桌面端使用，手机上看不到。")
            }
            .padding(.vertical, 16)
        }
        .background(Color.amux.mist)
        .navigationTitle("密钥")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(Color.amux.mist, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
    }
}

// MARK: - Pieces

struct TeamResourceDetailHeader: View {
    let symbol: String
    let title: String
    let subtitle: String?
    let summary: String
    var titleIsCode = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                Image(systemName: symbol)
                    .font(.system(size: 22, weight: .light))
                    .foregroundStyle(Color.amux.basalt)
                    .frame(width: 28)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(titleIsCode ? .system(size: 18, weight: .semibold, design: .monospaced)
                                          : .system(size: 20, weight: .semibold))
                        .foregroundStyle(Color.amux.onyx)
                        .textSelection(.enabled)
                    if let subtitle {
                        Text(subtitle)
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(Color.amux.slate)
                    }
                }
                Spacer(minLength: 0)
            }
            if !summary.isEmpty {
                Text(summary)
                    .font(.system(size: 14))
                    .foregroundStyle(Color.amux.basalt)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 24)
    }
}

struct TeamResourceTextBlock: View {
    let label: String
    let text: String
    var isCode = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label)
                .font(.system(size: 12))
                .foregroundStyle(Color.amux.slate)
            Text(text)
                .font(isCode ? .system(size: 12.5, design: .monospaced) : .system(size: 14))
                .foregroundStyle(Color.amux.onyx)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct TeamResourceDivider: View {
    var body: some View {
        Rectangle()
            .fill(Color.amux.hairline)
            .frame(height: 0.5)
            .padding(.leading, 14)
    }
}

struct TeamResourceDetailFootnote: View {
    let text: String
    var body: some View {
        Text(text)
            .font(.system(size: 12))
            .foregroundStyle(Color.amux.slate)
            .padding(.horizontal, 24)
    }
}
