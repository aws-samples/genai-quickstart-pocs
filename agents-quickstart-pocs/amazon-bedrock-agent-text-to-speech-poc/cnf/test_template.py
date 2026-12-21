"""Offline tests for ec2-streamlit-termplate.yaml. Run: python -m unittest -v test_template
Needs PyYAML only. No AWS calls."""
import os
import unittest

import yaml

HERE = os.path.dirname(os.path.abspath(__file__))


class _Loader(yaml.SafeLoader):
    pass


def _tag(loader, suffix, node):
    suffix = suffix if suffix == "Ref" else "Fn::" + suffix
    if isinstance(node, yaml.ScalarNode):
        return {suffix: loader.construct_scalar(node)}
    if isinstance(node, yaml.SequenceNode):
        return {suffix: loader.construct_sequence(node, deep=True)}
    return {suffix: loader.construct_mapping(node, deep=True)}


_Loader.add_multi_constructor("!", _tag)

with open(os.path.join(HERE, "ec2-streamlit-termplate.yaml")) as f:
    # _Loader subclasses SafeLoader (no arbitrary object construction).
    TEMPLATE = _Loader(f).get_single_data()

RES = TEMPLATE["Resources"]


def of_type(t):
    return [r for r in RES.values() if r["Type"] == t]


class TemplateTests(unittest.TestCase):
    def ingress_rules(self):
        rules = []
        for sg in of_type("AWS::EC2::SecurityGroup"):
            rules += sg["Properties"].get("SecurityGroupIngress", [])
        rules += [r["Properties"] for r in of_type("AWS::EC2::SecurityGroupIngress")]
        return rules

    def test_no_open_ingress_and_no_ssh(self):
        rules = self.ingress_rules()
        self.assertTrue(rules)
        for r in rules:
            self.assertNotIn(r.get("CidrIp"), ("0.0.0.0/0",))
            self.assertNotIn(r.get("CidrIpv6"), ("::/0",))
            self.assertNotEqual(r.get("FromPort"), 22)
            self.assertNotEqual(r.get("ToPort"), 22)

    def test_app_port_uses_parameter(self):
        app = [r for r in self.ingress_rules() if r["FromPort"] == 8501]
        self.assertEqual(len(app), 1)
        self.assertEqual(app[0]["CidrIp"], {"Ref": "AllowedIngressCidr"})
        p = TEMPLATE["Parameters"]["AllowedIngressCidr"]
        self.assertNotIn("Default", p)

    def test_no_managed_full_access(self):
        for role in of_type("AWS::IAM::Role"):
            for arn in role["Properties"].get("ManagedPolicyArns", []):
                self.assertFalse(arn.endswith("FullAccess"), arn)
                self.assertNotIn("S3FullAccess", arn)

    def test_s3_scoped_to_one_bucket(self):
        role = RES["EC2Role"]["Properties"]
        statements = [s for p in role["Policies"] for s in p["PolicyDocument"]["Statement"]]
        for s in statements:
            actions = s["Action"] if isinstance(s["Action"], list) else [s["Action"]]
            for a in actions:
                self.assertNotIn(a, ("*", "s3:*", "bedrock:*", "polly:*"))
            if any(a.startswith("s3:") for a in actions):
                self.assertIn("${S3BucketName}", s["Resource"]["Fn::Sub"])

    def test_imdsv2_required(self):
        for i in of_type("AWS::EC2::Instance"):
            self.assertEqual(i["Properties"]["MetadataOptions"]["HttpTokens"], "required")

    def test_volume_encrypted(self):
        for i in of_type("AWS::EC2::Instance"):
            mappings = i["Properties"]["BlockDeviceMappings"]
            self.assertTrue(mappings)
            for m in mappings:
                self.assertIs(m["Ebs"]["Encrypted"], True)


if __name__ == "__main__":
    unittest.main()
