//! The lines written to `claude`'s stdin (stream-json input, docs/design.md
//! §47 "実測"). No trailing newline: the writer adds it.

use serde_json::{Value, json};

/// A user message. `uuid` becomes the message's `uuid` in the transcript
/// (docs/design.md §61), the id a rewind names. With attachments `content` is
/// an array: their blocks (see [`super::attachments::check`]) in order, then
/// the text unless it is empty (docs/design.md §63); without, the plain string.
pub fn user_message(text: &str, uuid: &str, attachment_blocks: Vec<Value>) -> String {
    let content = if attachment_blocks.is_empty() {
        Value::String(text.to_string())
    } else {
        let mut blocks = attachment_blocks;
        if !text.trim().is_empty() {
            blocks.push(json!({ "type": "text", "text": text }));
        }
        Value::Array(blocks)
    };
    // The contents (a PDF is tens of MB) are moved in, not copied.
    let mut line = json!({
        "type": "user",
        "uuid": uuid,
        "message": { "role": "user", "content": null },
    });
    line["message"]["content"] = content;
    line.to_string()
}

/// What a deny says to `claude` by default.
pub const DENIED_MESSAGE: &str = "The user denied this tool use.";
/// What declining an AskUserQuestion says (docs/design.md §87).
pub const DECLINED_QUESTIONS_MESSAGE: &str = "The user declined to answer the questions.";

/// The input of an AskUserQuestion with the user's answers (question -> answer) added, which is
/// what `updatedInput` carries to have them reach the model (docs/design.md §87).
pub fn input_with_answers(input: &Value, answers: &serde_json::Map<String, Value>) -> Value {
    let mut input = input.clone();
    if let Some(object) = input.as_object_mut() {
        object.insert("answers".to_string(), Value::Object(answers.clone()));
    }
    input
}

/// The answer to a `can_use_tool` request: allow (with the tool's input,
/// and for "always" the `setMode` suggestion `claude` offered, which lasts
/// for this session only) or deny (saying `deny_message`, [`DENIED_MESSAGE`]
/// when `None`).
pub fn permission_response(
    request_id: &str,
    allow: bool,
    input: &Value,
    always: Option<&Value>,
    deny_message: Option<&str>,
) -> String {
    let response = if allow {
        let mut response = json!({ "behavior": "allow", "updatedInput": input });
        if let Some(suggestion) = always {
            response["updatedPermissions"] = json!([suggestion]);
        }
        response
    } else {
        json!({ "behavior": "deny", "message": deny_message.unwrap_or(DENIED_MESSAGE) })
    };
    json!({
        "type": "control_response",
        "response": { "subtype": "success", "request_id": request_id, "response": response },
    })
    .to_string()
}

fn control_request(request_id: &str, request: Value) -> String {
    json!({ "type": "control_request", "request_id": request_id, "request": request }).to_string()
}

pub fn set_model(request_id: &str, model: &str) -> String {
    control_request(
        request_id,
        json!({ "subtype": "set_model", "model": model }),
    )
}

pub fn set_permission_mode(request_id: &str, mode: &str) -> String {
    control_request(
        request_id,
        json!({ "subtype": "set_permission_mode", "mode": mode }),
    )
}

/// Rewinds the files to just before the user message `user_message_id`
/// (docs/design.md §61); `dry_run` only tells what would change.
pub fn rewind_files(request_id: &str, user_message_id: &str, dry_run: bool) -> String {
    control_request(
        request_id,
        json!({
            "subtype": "rewind_files",
            "user_message_id": user_message_id,
            "dry_run": dry_run,
        }),
    )
}

/// `initialize`: asks `claude` for what it knows of itself without a message;
/// the answer's `response.commands` is the slash commands and skills
/// (docs/design.md §73).
pub fn initialize(request_id: &str) -> String {
    control_request(request_id, json!({ "subtype": "initialize" }))
}

/// `apply_flag_settings` with `effortLevel`: changes the effort from the next
/// message on (docs/design.md §47 "実測"; there is no `set_effort` request).
pub fn apply_effort(request_id: &str, effort: &str) -> String {
    control_request(
        request_id,
        json!({ "subtype": "apply_flag_settings", "settings": { "effortLevel": effort } }),
    )
}

pub fn interrupt(request_id: &str) -> String {
    control_request(request_id, json!({ "subtype": "interrupt" }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(s: &str) -> Value {
        assert!(!s.contains('\n'));
        serde_json::from_str(s).unwrap()
    }

    #[test]
    fn user_message_shape() {
        let v = parse(&user_message("hi\nthere", "u-1", vec![]));
        assert_eq!(v["type"], "user");
        assert_eq!(v["message"]["content"], "hi\nthere");
        assert_eq!(v["uuid"], "u-1");
    }

    #[test]
    fn user_message_with_attachments_is_an_array() {
        let img =
            json!({"type":"image","source":{"type":"base64","media_type":"image/png","data":"AA"}});
        let doc = json!({"type":"document","source":{"type":"text","media_type":"text/plain","data":"x"},"title":"n.txt"});
        let v = parse(&user_message("look", "u-2", vec![img.clone(), doc.clone()]));
        assert_eq!(
            v["message"]["content"],
            json!([img, doc, {"type":"text","text":"look"}])
        );
        // No text block when the text is empty.
        let v = parse(&user_message("", "u-3", vec![img.clone()]));
        assert_eq!(v["message"]["content"], json!([img]));
        // Nor for text of whitespace only (the API refuses a blank block).
        let v = parse(&user_message(" \n ", "u-4", vec![img.clone()]));
        assert_eq!(v["message"]["content"], json!([img]));
    }

    #[test]
    fn permission_responses() {
        let input = json!({"command": "ls"});
        let v = parse(&permission_response("r1", true, &input, None, None));
        assert_eq!(v["response"]["request_id"], "r1");
        assert_eq!(v["response"]["response"]["behavior"], "allow");
        assert_eq!(v["response"]["response"]["updatedInput"], input);
        assert!(
            v["response"]["response"]
                .get("updatedPermissions")
                .is_none()
        );

        let suggestion = json!({"type":"setMode","mode":"acceptEdits","destination":"session"});
        let v = parse(&permission_response(
            "r1",
            true,
            &input,
            Some(&suggestion),
            None,
        ));
        assert_eq!(
            v["response"]["response"]["updatedPermissions"][0],
            suggestion
        );

        let v = parse(&permission_response(
            "r1",
            false,
            &input,
            Some(&suggestion),
            None,
        ));
        assert_eq!(v["response"]["response"]["behavior"], "deny");
        assert!(
            v["response"]["response"]
                .get("updatedPermissions")
                .is_none()
        );
        assert_eq!(
            v["response"]["response"]["message"],
            "The user denied this tool use."
        );

        let v = parse(&permission_response(
            "r1",
            false,
            &input,
            None,
            Some(DECLINED_QUESTIONS_MESSAGE),
        ));
        assert_eq!(
            v["response"]["response"]["message"],
            "The user declined to answer the questions."
        );
    }

    #[test]
    fn answers_are_added_to_the_input() {
        let input =
            json!({"questions":[{"question":"Q?","header":"H","options":[],"multiSelect":false}]});
        let answers = json!({"Q?":"A"});
        let with = input_with_answers(&input, answers.as_object().unwrap());
        assert_eq!(with["questions"], input["questions"]);
        assert_eq!(with["answers"], answers);
        let v = parse(&permission_response("r1", true, &with, None, None));
        assert_eq!(
            v["response"]["response"]["updatedInput"]["answers"],
            answers
        );
        // Not an object: left as it is.
        assert_eq!(
            input_with_answers(&Value::Null, answers.as_object().unwrap()),
            Value::Null
        );
    }

    #[test]
    fn control_requests() {
        let v = parse(&set_model("a", "sonnet"));
        assert_eq!(v["type"], "control_request");
        assert_eq!(v["request"]["subtype"], "set_model");
        assert_eq!(v["request"]["model"], "sonnet");
        assert_eq!(
            parse(&set_permission_mode("b", "plan"))["request"]["mode"],
            "plan"
        );
        assert_eq!(parse(&interrupt("c"))["request"]["subtype"], "interrupt");
        let v = parse(&apply_effort("e", "xhigh"));
        assert_eq!(
            v["request"],
            json!({"subtype":"apply_flag_settings","settings":{"effortLevel":"xhigh"}})
        );
        let v = parse(&initialize("i"));
        assert_eq!(v["type"], "control_request");
        assert_eq!(v["request_id"], "i");
        assert_eq!(v["request"], json!({"subtype":"initialize"}));
        let v = parse(&rewind_files("d", "u-9", true));
        assert_eq!(v["request_id"], "d");
        assert_eq!(v["request"]["subtype"], "rewind_files");
        assert_eq!(v["request"]["user_message_id"], "u-9");
        assert_eq!(v["request"]["dry_run"], true);
        assert_eq!(
            parse(&rewind_files("d", "u-9", false))["request"]["dry_run"],
            false
        );
    }
}
