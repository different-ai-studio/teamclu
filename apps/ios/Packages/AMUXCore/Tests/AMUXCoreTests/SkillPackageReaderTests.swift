import Testing
import Foundation
@testable import AMUXCore

/// Fixtures made with Python's zipfile, which writes the same Deflate/stored
/// entries the Rust `zip` crate does.
@Suite("Skill package reader")
struct SkillPackageReaderTests {
    static let deflated = Data(base64Encoded: "UEsDBBQAAAAIAPagjl0zRq4KCgAAAAgAAAAOAAAAc2NyaXB0cy9ydW4uc2hLTc7IV8jI5AIAUEsDBBQAAAAIAPagjl3hWw1ySQAAAE4AAAAIAAAAU0tJTEwubWTT1dXlykvMTbVSSEktyMmv1E3OSE3O5kpJLU4uyiwoyczPs1Ko4NIFquJSVnABK1GAKOF62j/x6Y7mp529zxY3PJu/9HFDExcAUEsBAhQDFAAAAAgA9qCOXTNGrgoKAAAACAAAAA4AAAAAAAAAAAAAAIABAAAAAHNjcmlwdHMvcnVuLnNoUEsBAhQDFAAAAAgA9qCOXeFbDXJJAAAATgAAAAgAAAAAAAAAAAAAAIABNgAAAFNLSUxMLm1kUEsFBgAAAAACAAIAcgAAAKUAAAAAAA==")!
    static let storedNested = Data(base64Encoded: "UEsDBBQAAAAAAPagjl3xu3kdCQAAAAkAAAANAAAAcGFjay9TS0lMTC5tZCMgTmVzdGVkClBLAwQUAAAAAAD2oI5dHaRTxQkAAAAJAAAAEgAAAHBhY2svZG9jcy9TS0lMTC5tZCMgRGVlcGVyClBLAQIUAxQAAAAAAPagjl3xu3kdCQAAAAkAAAANAAAAAAAAAAAAAACAAQAAAABwYWNrL1NLSUxMLm1kUEsBAhQDFAAAAAAA9qCOXR2kU8UJAAAACQAAABIAAAAAAAAAAAAAAIABNAAAAHBhY2svZG9jcy9TS0lMTC5tZFBLBQYAAAAAAgACAHsAAABtAAAAAAA=")!
    static let noSkill = Data(base64Encoded: "UEsDBBQAAAAIAPagjl2ySXM5BwAAAAUAAAAJAAAAUkVBRE1FLm1ky8vPS+UCAFBLAQIUAxQAAAAIAPagjl2ySXM5BwAAAAUAAAAJAAAAAAAAAAAAAACAAQAAAABSRUFETUUubWRQSwUGAAAAAAEAAQA3AAAALgAAAAAA")!

    @Test("inflates a Deflate SKILL.md at the package root")
    func deflatedRoot() throws {
        let md = try #require(try SkillPackageReader.skillMarkdown(fromZip: Self.deflated))
        #expect(md.hasPrefix("---\nname: deploy-check"))
        #expect(md.contains("发布前检查。"))
        #expect(skillMarkdownBody(md) == "# Deploy check\n\n发布前检查。")
    }

    @Test("takes the shallowest SKILL.md from a wrapped, stored package")
    func storedNested() throws {
        let md = try SkillPackageReader.skillMarkdown(fromZip: Self.storedNested)
        #expect(md == "# Nested\n")
    }

    @Test("nil when the package has no SKILL.md; throws on non-zip bytes")
    func missingAndGarbage() throws {
        #expect(try SkillPackageReader.skillMarkdown(fromZip: Self.noSkill) == nil)
        #expect(throws: SkillPackageReader.ReadError.notAZip) {
            try SkillPackageReader.skillMarkdown(fromZip: Data("not a zip at all, just text".utf8))
        }
    }

    @Test("front matter is stripped only when it is closed")
    func frontMatter() {
        #expect(skillMarkdownBody("# Title\n") == "# Title\n")
        #expect(skillMarkdownBody("---\nname: x\n# never closed") == "---\nname: x\n# never closed")
        #expect(skillMarkdownBody("---\nname: x\n---\nbody") == "body")
    }

    @Test("sha256 hex matches the contentHash form")
    func sha() {
        #expect(SkillPackageReader.sha256Hex(Data("abc".utf8))
                == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    }
}
